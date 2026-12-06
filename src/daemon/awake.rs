//! Keeping the Mac awake through a switch. The confirm deadline is wall-clock time and runs on while the machine
//! sleeps, so an idle sleep between a switch and its confirm would pass the deadline and roll back a generation that
//! was healthy. `caffeinate` holds a power assertion for as long as it runs, and the kernel ends it with the process.

use super::lock;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

/// A power assertion, held while the supervisor finds a switch under way or pending (`Daemon::keep_awake`) and let go
/// otherwise, at shutdown and before a `reexec`. Best effort: the transaction never waits for it or fails with it.
pub(super) struct KeepAwake {
    /// The command that holds the assertion until it is killed; None where the daemon holds none.
    command: Option<Vec<String>>,
    /// Taken alone: nothing else is locked while it is held, and it is held across the spawn and the kill, so two
    /// callers never both start one. Neither waits on more than the kernel.
    held: Mutex<Held>,
}

enum Held {
    Off,
    On(Child),
    /// The command could not be started. It is tried again only after the next let-go, so a missing command is
    /// reported once per switch, not at every supervision pass.
    Failed,
}

impl KeepAwake {
    /// `caffeinate` on macOS (`-i` idle sleep, `-s` system sleep on AC power), tied to this process by `-w` so that a
    /// daemon that dies without letting go leaves nothing behind; nothing elsewhere.
    pub(super) fn new() -> KeepAwake {
        let caffeinate = ["/usr/bin/caffeinate", "-i", "-s", "-w"].map(String::from);
        KeepAwake::with(cfg!(target_os = "macos").then(|| {
            caffeinate
                .into_iter()
                .chain([std::process::id().to_string()])
                .collect()
        }))
    }

    fn with(command: Option<Vec<String>>) -> KeepAwake {
        KeepAwake {
            command,
            held: Mutex::new(Held::Off),
        }
    }

    /// Hold the assertion when `wanted`, let go of it otherwise. Gives the error of a command that cannot start, for
    /// the caller to log; nothing else changes then.
    pub(super) fn hold(&self, wanted: bool) -> Option<String> {
        let mut held = lock(&self.held);
        match (&mut *held, wanted) {
            (Held::Off, true) => {
                let (program, args) = self.command.as_deref()?.split_first()?;
                let started = Command::new(program)
                    .args(args)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
                match started {
                    Ok(child) => *held = Held::On(child),
                    Err(e) => {
                        *held = Held::Failed;
                        return Some(format!(
                            "cannot run {program} to keep the machine awake until the confirm: {e}; an idle sleep \
                             before the confirm may pass its deadline"
                        ));
                    }
                }
            }
            (Held::On(child), false) => {
                // Killed, then reaped so it leaves no zombie. A kill that fails finds it exited already, which the
                // wait reaps as well.
                let _ = child.kill();
                let _ = child.wait();
                *held = Held::Off;
            }
            (Held::Failed, false) => *held = Held::Off,
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustix::process::{Pid, test_kill_process};

    fn held_pid(awake: &KeepAwake) -> Option<u32> {
        match &*lock(&awake.held) {
            Held::On(child) => Some(child.id()),
            _ => None,
        }
    }

    /// Whether `pid` names a process, a zombie included: one that is gone was reaped.
    fn exists(pid: u32) -> bool {
        test_kill_process(Pid::from_raw(i32::try_from(pid).unwrap()).unwrap()).is_ok()
    }

    #[test]
    fn the_command_runs_while_wanted_and_is_killed_and_reaped_when_let_go() {
        let awake = KeepAwake::with(Some(vec!["sleep".into(), "600".into()]));
        assert_eq!(awake.hold(false), None, "nothing to let go of");
        assert_eq!(held_pid(&awake), None);

        assert_eq!(awake.hold(true), None);
        let pid = held_pid(&awake).expect("the command runs");
        assert!(exists(pid));
        assert_eq!(awake.hold(true), None);
        assert_eq!(
            held_pid(&awake),
            Some(pid),
            "wanted again, the same one runs on"
        );

        assert_eq!(awake.hold(false), None);
        assert_eq!(held_pid(&awake), None);
        assert!(!exists(pid), "{pid} must be killed and reaped");
    }

    #[test]
    fn a_command_that_cannot_start_is_reported_once_per_hold() {
        let awake = KeepAwake::with(Some(vec!["/nonexistent/caffeinate".into()]));
        let error = awake.hold(true).expect("the failure is reported");
        assert!(error.contains("/nonexistent/caffeinate"), "{error}");
        assert_eq!(awake.hold(true), None, "reported once, not at every pass");
        assert_eq!(awake.hold(false), None);
        assert!(awake.hold(true).is_some(), "the next switch tries again");

        // Where the daemon holds nothing, wanting it starts nothing.
        let nothing = KeepAwake::with(None);
        assert_eq!(nothing.hold(true), None);
        assert_eq!(held_pid(&nothing), None);
    }
}
