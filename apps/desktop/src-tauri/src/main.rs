#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    leaf_desktop_lib::prepare_host_environment();
    leaf_desktop_lib::run();
}
