//! 用户可调的内核设置。配置文本由 fg-compiler 编译（`compiler/compile.rs`），DNS / TUN 模板也在那里。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Rule,
    Global,
    Direct,
}

impl Mode {
    pub fn label(self) -> &'static str {
        match self {
            Mode::Rule => "规则",
            Mode::Global => "全局",
            Mode::Direct => "直连",
        }
    }
}

/// 用户可调的内核设置，整体以 JSON 存在 `settings` 表的 `core.settings` 键下。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CoreSettings {
    pub mode: Mode,
    pub tun: bool,
    pub allow_lan: bool,
    pub mixed_port: u16,
    pub system_proxy: bool,
}

impl Default for CoreSettings {
    fn default() -> Self {
        Self {
            mode: Mode::Rule,
            tun: false,
            allow_lan: false,
            // 不用 7890：开发机上 FlClash 占着 7890–7892（父任务 implement.md「测试隔离」）
            mixed_port: 17890,
            system_proxy: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_deserialize_with_missing_fields() {
        // 旧版本存下的设置缺字段时用默认值补齐，而不是读取失败
        let s: CoreSettings = serde_json::from_str(r#"{"mode":"direct"}"#).expect("parse");
        assert_eq!(s.mode, Mode::Direct);
        assert_eq!(s.mixed_port, 17890);
    }
}
