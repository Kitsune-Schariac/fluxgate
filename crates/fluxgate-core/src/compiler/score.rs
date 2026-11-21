//! 智能组打分表达式（Rhai，本任务 design.md §4.1）。
//!
//! 这里只负责「保存时校验」和引擎构造；fg-switch-engine 复用 [`engine`] 与 [`VARIABLES`] 做实际打分，
//! 两边用同一套变量表和限制，保证保存时能过的表达式运行时不会因为变量名对不上而全部失败。

use rhai::packages::{ArithmeticPackage, BasicMathPackage, LogicPackage, Package};
use rhai::{Dynamic, Engine, Scope};

/// 表达式可用的指标变量（父任务 design.md §5）。顺序即界面上的提示顺序。
pub const VARIABLES: &[&str] = &[
    "latency_last",
    "latency_p50",
    "latency_avg",
    "jitter",
    "fail_rate_10m",
    "fail_rate_1h",
    "samples_1h",
    "consecutive_fails",
];

/// 表达式长度上限：打分公式通常几十个字符，限制长度也就限制了解析和计算的开销。
pub const MAX_LEN: usize = 500;

/// 构造打分用的引擎。只带算术、数学函数（abs、sqrt、floor 等）和比较（min、max），
/// 不带字符串、数组、时间等包：表达式只需要算数，多余的包只会扩大可被滥用的面。
pub fn engine() -> Engine {
    let mut engine = Engine::new_raw();
    engine.register_global_module(ArithmeticPackage::new().as_shared_module());
    engine.register_global_module(BasicMathPackage::new().as_shared_module());
    engine.register_global_module(LogicPackage::new().as_shared_module());
    // 严格变量：拼错的变量名在编译期就报错，而不是等到引擎运行时每个节点都算失败
    engine.set_strict_variables(true);
    // eval 能在运行时编译任意脚本，绕过 compile_expression 的「只允许表达式」限制
    engine.disable_symbol("eval");
    engine.set_max_operations(10_000);
    engine.set_max_expr_depths(32, 32);
    engine.set_max_string_size(256);
    engine
}

/// 以给定的指标值构造作用域。变量一律是浮点数：延迟、失败率天然是小数，统一类型免得 INT / FLOAT 混算出意外。
pub fn scope(values: &[f64; 8]) -> Scope<'static> {
    let mut scope = Scope::new();
    for (name, value) in VARIABLES.iter().zip(values) {
        scope.push(*name, *value);
    }
    scope
}

/// 保存时校验：能编译（只允许表达式、变量都认识），并且用一组示例值试算出数字。
/// 返回面向用户的中文错误。
pub fn validate(expr: &str) -> Result<(), String> {
    let expr = expr.trim();
    if expr.is_empty() {
        return Err("打分表达式不能为空".into());
    }
    if expr.chars().count() > MAX_LEN {
        return Err(format!("打分表达式不能超过 {MAX_LEN} 个字符"));
    }
    let engine = engine();
    // 示例值取一个「正常节点」的量级，只用来确认结果类型，不关心数值本身
    let mut scope = scope(&[120.0, 110.0, 115.0, 8.0, 0.0, 0.02, 60.0, 0.0]);
    let ast = engine
        .compile_expression_with_scope(&scope, expr)
        .map_err(|e| format!("打分表达式有误：{e}"))?;
    let value: Dynamic = engine
        .eval_ast_with_scope(&mut scope, &ast)
        .map_err(|e| format!("打分表达式试算失败：{e}"))?;
    if value.is_int() || value.is_float() {
        Ok(())
    } else {
        Err(format!(
            "打分表达式的结果必须是数字，现在是 {}",
            value.type_name()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn err(expr: &str) -> String {
        validate(expr).expect_err("must be rejected")
    }

    #[test]
    fn accepts_benchmark_expression_and_math_functions() {
        validate("fail_rate_1h * 1000 + latency_p50").expect("benchmark");
        // 浮点与整数字面量混算
        validate("latency_p50 + 2 * jitter").expect("mixed int float");
        validate("max(latency_last, latency_avg) + abs(jitter) + sqrt(samples_1h)").expect("fns");
        validate("if consecutive_fails > 2.0 { 99999.0 } else { latency_p50 }").expect("if expr");
    }

    #[test]
    fn rejects_unknown_variable_at_compile_time() {
        let e = err("latency_p05 + 1");
        assert!(e.contains("latency_p05"), "{e}");
    }

    #[test]
    fn rejects_statements() {
        for expr in [
            "let x = 1; x",
            "loop { }",
            "fn f() { 1 } f()",
            "latency_p50 = 1",
            "while true { }",
        ] {
            let e = err(expr);
            assert!(e.starts_with("打分表达式有误"), "{expr}: {e}");
        }
    }

    #[test]
    fn rejects_eval() {
        let e = err(r#"eval("1")"#);
        assert!(e.starts_with("打分表达式有误"), "{e}");
    }

    #[test]
    fn rejects_non_numeric_result() {
        assert!(err("latency_p50 > 100.0").contains("必须是数字"));
        assert!(err(r#""fast""#).contains("必须是数字"));
    }

    #[test]
    fn rejects_empty_and_too_long() {
        assert!(err("  ").contains("不能为空"));
        let long = "1+".repeat(MAX_LEN) + "1";
        assert!(err(&long).contains("不能超过"));
    }

    #[test]
    fn rejects_runtime_errors_in_trial() {
        // 整数除零在试算时报错；浮点除零得到 inf，是合法数字
        assert!(err("1 / 0").starts_with("打分表达式试算失败"));
        validate("latency_p50 / 0.0").expect("float division by zero is inf");
    }

    #[test]
    fn deep_nesting_hits_depth_limit() {
        let expr = format!("{}1{}", "(".repeat(64), ")".repeat(64));
        assert!(err(&expr).starts_with("打分表达式有误"));
    }

    #[test]
    fn max_operations_bounds_evaluation() {
        // 表达式里没有循环，正常公式远到不了上限；这里把上限调到很低，确认超限时报错而不是卡死
        let mut engine = engine();
        engine.set_max_operations(3);
        let mut scope = scope(&[0.0; 8]);
        let ast = engine
            .compile_expression_with_scope(&scope, "latency_p50 + jitter + samples_1h + jitter")
            .expect("compile");
        let e = engine
            .eval_ast_with_scope::<Dynamic>(&mut scope, &ast)
            .expect_err("too many operations");
        assert!(e.to_string().contains("operations"), "{e}");
    }
}
