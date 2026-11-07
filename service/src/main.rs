//! fluxgate-svc 骨架。
//!
//! 现阶段只是一个能编译、能报版本的空壳，不注册 Windows 服务、不监听管道。
//! 服务控制分发（windows-service）、管道监听、调用方校验与配置净化都在 fg-core-runtime 实现，
//! 安全边界见父任务 design.md §2。

fn main() {
    println!(
        "fluxgate-svc {} (scaffold, protocol v{}, pipe {})",
        env!("CARGO_PKG_VERSION"),
        svc_proto::PROTOCOL_VERSION,
        svc_proto::PIPE_NAME
    );
}
