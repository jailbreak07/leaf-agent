#![cfg(windows)]

use std::fs::File;
use std::io::Write;
use std::os::windows::io::FromRawHandle;
use std::os::windows::process::CommandExt;
use std::process::{self, Command};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{GetLastError, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::PIPE_ACCESS_OUTBOUND;
use windows_sys::Win32::System::Console::{SetConsoleCtrlHandler, CTRL_BREAK_EVENT};
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

static GOT_BREAK: AtomicBool = AtomicBool::new(false);

unsafe extern "system" fn handle_break(event: u32) -> i32 {
    if event == CTRL_BREAK_EVENT {
        GOT_BREAK.store(true, Ordering::SeqCst);
        return 1;
    }
    0
}

// The supervised copy of the test binary also hosts the late control pipe,
// so STOP cannot arrive before the handler is ready.
fn run_child(pipe: &str) -> ! {
    assert_ne!(unsafe { SetConsoleCtrlHandler(Some(handle_break), 1) }, 0);
    thread::sleep(Duration::from_millis(2300));
    let name: Vec<_> = pipe.encode_utf16().chain([0]).collect();
    let raw = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_OUTBOUND,
            0,
            1,
            256,
            0,
            0,
            ptr::null(),
        )
    };
    assert_ne!(raw, INVALID_HANDLE_VALUE);
    let mut server = unsafe { File::from_raw_handle(raw) };
    if unsafe { ConnectNamedPipe(raw, ptr::null_mut()) } == 0 {
        assert_eq!(unsafe { GetLastError() }, ERROR_PIPE_CONNECTED);
    }
    server.write_all(b"STOP\n").unwrap();
    while !GOT_BREAK.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(10));
    }
    // Finishing this cleanup and propagating its exit code requires >250 ms.
    thread::sleep(Duration::from_millis(500));
    process::exit(42);
}

#[test]
fn hidden_child_receives_break_after_late_pipe_connection() {
    const CHILD_PIPE: &str = "LEAF_PROC_TEST_CHILD_PIPE";
    if let Ok(pipe) = std::env::var(CHILD_PIPE) {
        run_child(&pipe);
    }

    let owner = process::id().to_string();
    let pipe = format!(r"\\.\pipe\leaf-proc-test-{owner}");
    let mut supervisor = Command::new(env!("CARGO_BIN_EXE_leaf-proc"))
        .creation_flags(CREATE_NO_WINDOW)
        .env(CHILD_PIPE, &pipe)
        .args([
            "--owner-pid",
            &owner,
            "--owner-pipe",
            &pipe,
            "--windows-hide",
            "--grace-ms",
            "3000",
            "--",
        ])
        .arg(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "hidden_child_receives_break_after_late_pipe_connection",
        ])
        .spawn()
        .unwrap();

    let started = Instant::now();
    loop {
        if let Some(exit) = supervisor.try_wait().unwrap() {
            assert_eq!(exit.code(), Some(42));
            break;
        }
        if started.elapsed() > Duration::from_secs(15) {
            let _ = supervisor.kill();
            let _ = supervisor.wait();
            panic!("timed out waiting for STOP over the late owner pipe");
        }
        thread::sleep(Duration::from_millis(25));
    }
}
