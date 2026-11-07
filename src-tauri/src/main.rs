// release 下不弹控制台窗口；debug 保留控制台方便看日志
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    fluxgate_lib::run()
}
