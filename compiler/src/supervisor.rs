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
    presented: Option<u64>,
    telemetry: Option<[u32; 4]>,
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
            presented: None,
            telemetry: None,
        })
    }

    pub(crate) fn start(path: &Path) -> io::Result<Self> {
        let mut worker = Self::spawn(path)?;
        worker.send("start")?;
        worker.expect("active 0")?;
        Ok(worker)
    }

    pub(crate) fn pid(&self) -> u32 {
        self.child.id()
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

    pub(crate) fn prepare(
        mode: &str,
        path: &Path,
        tick: u64,
        paused: bool,
        bytes: &[u8],
    ) -> io::Result<Self> {
        Self::spawn(path)?.activate(mode, tick, paused, bytes)
    }

    pub(crate) fn warm(path: &Path) -> io::Result<Self> {
        let mut candidate = Self::spawn(path)?;
        candidate.send("warm")?;
        candidate.expect("warmed")?;
        Ok(candidate)
    }

    fn activate(mut self, mode: &str, tick: u64, paused: bool, bytes: &[u8]) -> io::Result<Self> {
        let candidate = &mut self;
        candidate.send(&format!("{mode} {paused} {}", bytes.len()))?;
        candidate.channel.get_mut().write_all(bytes)?;
        candidate.expect(&format!("ready {tick}"))?;
        if let Some([pairs, ms, parity, links]) = candidate.telemetry.take() {
            candidate.send(&format!("commit {pairs} {ms} {parity} {links}"))?;
        } else {
            candidate.send("commit")?;
        }
        candidate.expect(&format!("active {tick}"))?;
        Ok(self)
    }

    pub(crate) fn surface(&mut self, graphics: bool) -> io::Result<String> {
        self.send(if graphics {
            "__hush_graphics"
        } else {
            "__hush_surface"
        })?;
        let header = self.reply()?;
        if !header.starts_with("vertices ")
            && !header.starts_with("particles ")
            && !header.starts_with("compute ")
            && !header.starts_with("rgba ")
            && !header.starts_with("draw ")
        {
            return Err(io::Error::other(header));
        }
        self.presented = header
            .split_whitespace()
            .nth(3)
            .and_then(|s| s.parse().ok());
        Ok(header)
    }

    pub(crate) fn frame(&mut self) -> io::Result<String> {
        self.send("__hush_frame")?;
        let header = self.reply()?;
        let words = header.split_whitespace().collect::<Vec<_>>();
        let ["frame", width, height, _, _] = words.as_slice() else {
            return Err(io::Error::other("invalid preview header"));
        };
        let w = width.parse::<usize>().map_err(io::Error::other)?;
        let h = height.parse::<usize>().map_err(io::Error::other)?;
        if !(1..=560).contains(&w) || !(1..=360).contains(&h) {
            return Err(io::Error::other("invalid preview dimensions"));
        }
        let mut rgb = vec![0; w * h * 3];
        self.channel.read_exact(&mut rgb)?;
        let mut line = format!("{header} ");
        line.reserve(rgb.len() * 2);
        const HEX: &[u8] = b"0123456789abcdef";
        for byte in rgb {
            line.push(HEX[(byte >> 4) as usize] as char);
            line.push(HEX[(byte & 15) as usize] as char);
        }
        Ok(line)
    }

    pub(crate) fn checkpoint(&mut self, exact: bool) -> io::Result<(u64, bool, Vec<u8>)> {
        let state = self.capture(if exact { "__hush_save" } else { "reload" })?;
        if !exact {
            self.send("resume")?;
            self.expect(&format!("active {}", state.0))?;
        }
        Ok(state)
    }

    fn capture(&mut self, command: &str) -> io::Result<(u64, bool, Vec<u8>)> {
        self.send(command)?;
        let header = self.reply()?;
        let words = header.split_whitespace().collect::<Vec<_>>();
        let ["checkpoint", tick, paused, size, stats @ ..] = words.as_slice() else {
            return Err(io::Error::other("invalid checkpoint header"));
        };
        self.telemetry = if let [a, b, c, d] = stats {
            let value = |s: &&str| s.parse::<u32>().map_err(io::Error::other);
            Some([value(a)?, value(b)?, value(c)?, value(d)?])
        } else {
            None
        };
        let tick = tick.parse::<u64>().map_err(io::Error::other)?;
        let paused = paused.parse::<bool>().map_err(io::Error::other)?;
        let size = size.parse::<usize>().map_err(io::Error::other)?;
        if size > MAX_BYTES {
            return Err(io::Error::other("oversized checkpoint"));
        }
        let mut bytes = vec![0; size];
        self.channel.read_exact(&mut bytes)?;
        Ok((tick, paused, bytes))
    }

    pub(crate) fn reload(
        &mut self,
        path: &Path,
        publish: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<(bool, String)> {
        self.replace(path, false, |_, _, _| publish())
    }

    pub(crate) fn replace(
        &mut self,
        path: &Path,
        exact: bool,
        publish: impl FnOnce(u64, bool, &[u8]) -> io::Result<()>,
    ) -> io::Result<(bool, String)> {
        self.replace_ready(path, exact, None, publish)
    }

    pub(crate) fn replace_ready(
        &mut self,
        path: &Path,
        exact: bool,
        ready: Option<Self>,
        publish: impl FnOnce(u64, bool, &[u8]) -> io::Result<()>,
    ) -> io::Result<(bool, String)> {
        let (tick, paused, bytes) = self.capture(if ready.is_some() {
            "__hush_freeze_plan"
        } else if exact {
            "__hush_freeze"
        } else {
            "reload"
        })?;
        let pid = self.child.id();
        report(format!(
            "Reload checkpoint pid {pid} tick {tick} paused {paused}"
        ));
        let next = if bytes.is_empty() {
            Err(io::Error::other("could not capture checkpoint"))
        } else {
            match ready {
                Some(mut warmed) => {
                    warmed.telemetry = self.telemetry.take();
                    warmed.activate(
                        if !paused && self.presented == Some(tick) {
                            "promote-next"
                        } else {
                            "promote"
                        },
                        tick,
                        paused,
                        &bytes,
                    )
                }
                None => Self::prepare(
                    if exact { "promote" } else { "prepare" },
                    path,
                    tick,
                    paused,
                    &bytes,
                ),
            }
            .and_then(|worker| {
                publish(tick, paused, &bytes)?;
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
                if exact {
                    // This worker is frozen and cannot overwrite the shared surface.
                    let _ = std::thread::Builder::new()
                        .name("hushc-retire".into())
                        .spawn(move || old.stop());
                } else {
                    old.stop();
                }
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
