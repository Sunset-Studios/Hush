use std::{
    io::{self, BufRead, BufReader, Read, Write},
    os::{fd::OwnedFd, unix::net::UnixStream},
    path::Path,
    process::{Child, Command},
    time::{Duration, Instant},
};

pub(crate) const MAX_BYTES: usize = 160 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(15);

/// Keep a complete status line together when the worker redraws stderr.
fn report(message: String) {
    let _ = io::stderr().write_all(format!("{message}\n").as_bytes());
}

pub(crate) struct Worker {
    child: Child,
    channel: BufReader<UnixStream>,
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Worker {
    fn spawn(path: &Path) -> io::Result<Self> {
        let (parent, child) = UnixStream::pair()?;
        parent.set_read_timeout(Some(TIMEOUT))?;
        parent.set_write_timeout(Some(TIMEOUT))?;
        let child = Command::new(path)
            .arg("--live-worker")
            .stdin(OwnedFd::from(child.try_clone()?))
            .stdout(OwnedFd::from(child))
            .spawn()?;
        Ok(Self {
            child,
            channel: BufReader::new(parent),
        })
    }

    pub(crate) fn start(path: &Path) -> io::Result<Self> {
        let mut worker = Self::spawn(path)?;
        worker.send("start")?;
        worker.expect("active 0")?;
        Ok(worker)
    }

    pub(crate) fn running(&mut self) -> io::Result<bool> {
        Ok(self.child.try_wait()?.is_none())
    }

    pub(crate) fn input(&mut self, command: &str) -> io::Result<()> {
        self.send(&format!("__hush_input {command}"))?;
        self.expect("accepted")
    }

    pub(crate) fn status(&mut self) -> io::Result<String> {
        self.send("__hush_status")?;
        self.reply()
    }

    pub(crate) fn send(&mut self, line: &str) -> io::Result<()> {
        writeln!(self.channel.get_mut(), "{line}")
    }

    fn reply(&mut self) -> io::Result<String> {
        let mut line = String::new();
        self.channel.by_ref().take(1024).read_line(&mut line)?;
        if !line.ends_with('\n') {
            return Err(io::Error::other(
                "worker exited or sent an incomplete reply",
            ));
        }
        line.pop();
        Ok(line)
    }

    fn expect(&mut self, message: &str) -> io::Result<()> {
        let reply = self.reply()?;
        if let Some(reason) = reply.strip_prefix("rejected ") {
            return Err(io::Error::other(reason.to_owned()));
        }
        if reply != message {
            return Err(io::Error::other("unexpected worker response"));
        }
        Ok(())
    }

    fn prepare(path: &Path, tick: u64, paused: bool, bytes: &[u8]) -> io::Result<Self> {
        let mut candidate = Self::spawn(path)?;
        candidate.send(&format!("prepare {paused} {}", bytes.len()))?;
        candidate.channel.get_mut().write_all(bytes)?;
        candidate.expect(&format!("ready {tick}"))?;
        candidate.send("commit")?;
        candidate.expect(&format!("active {tick}"))?;
        Ok(candidate)
    }

    pub(crate) fn reload(
        &mut self,
        path: &Path,
        publish: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<(bool, String)> {
        self.send("reload")?;
        let header = self.reply()?;
        let words = header.split_whitespace().collect::<Vec<_>>();
        let ["checkpoint", tick, paused, size] = words.as_slice() else {
            return Err(io::Error::other("invalid checkpoint header"));
        };
        let tick = tick.parse::<u64>().map_err(io::Error::other)?;
        let paused = paused.parse::<bool>().map_err(io::Error::other)?;
        let size = size.parse::<usize>().map_err(io::Error::other)?;
        if size > MAX_BYTES {
            return Err(io::Error::other("oversized checkpoint"));
        }
        let mut bytes = vec![0; size];
        self.channel.read_exact(&mut bytes)?;
        let pid = self.child.id();
        report(format!(
            "Reload checkpoint pid {pid} tick {tick} paused {paused}"
        ));
        let next = if bytes.is_empty() {
            Err(io::Error::other("could not capture checkpoint"))
        } else {
            Self::prepare(path, tick, paused, &bytes).and_then(|worker| {
                publish()?;
                Ok(worker)
            })
        };
        let result = match next {
            Err(error) => {
                self.send("resume")?;
                self.expect(&format!("active {tick}"))?;
                let reason = match error.kind() {
                    io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => {
                        "candidate timed out".to_owned()
                    }
                    _ => error.to_string(),
                };
                (
                    false,
                    format!("Reload rolled back pid {pid} tick {tick} paused {paused} ({reason})"),
                )
            }
            Ok(candidate) => {
                let mut old = std::mem::replace(self, candidate);
                old.stop();
                (
                    true,
                    format!(
                        "Reload committed pid {} tick {tick} paused {paused}",
                        self.child.id()
                    ),
                )
            }
        };
        report(result.1.clone());
        Ok(result)
    }

    pub(crate) fn stop(&mut self) {
        let _ = self.send("quit");
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(2) {
            if !matches!(self.child.try_wait(), Ok(None)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
