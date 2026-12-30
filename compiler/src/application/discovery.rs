//! Discover memory-to-memory image codecs. Only the package inventory is
//! trusted. Model responses and saved locks pass through the same ABI checks.
use super::*;
use crate::native;
use std::{
    collections::BTreeMap,
    fs,
    process::{Command, Stdio},
};

const SOURCES: &str = include_str!("../../libraries/headers.json");
const CODE: &str = include_str!("codec.c.in");

#[derive(Deserialize)]
struct Source {
    name: String,
    source: String,
    sha256: String,
    license: String,
    license_sha256: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    encode: String,
    decode: String,
    record: String,
    width: String,
    height: String,
    channels: String,
    size_parameter: String,
    channels_parameter: String,
    release: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Lock {
    fingerprint: String,
    pub(super) operation: String,
    binding: Binding,
    #[serde(skip)]
    sdk: PathBuf,
    #[serde(skip)]
    code: String,
}

fn ident(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

// Use a small closed ABI vocabulary. Read argument order and types from
// preprocessed declarations, never from the model. Reject incompatible roles.
fn call(header: &str, name: &str, roles: &[(&str, &str, &str)]) -> Result<String> {
    ensure!(ident(name), "invalid symbol");
    let params = header
        .split(';')
        .find_map(|decl| {
            let (prefix, args) = decl.trim().split_once('(')?;
            let (ret, symbol) = prefix.rsplit_once('*')?;
            (ret.trim() == "void" && symbol.trim() == name)
                .then_some(args.trim().strip_suffix(')')?)
        })
        .with_context(|| format!("expected declared void pointer result for {name}"))?;
    // Unique ABI types are unambiguous. For repeated types require
    // an exact parameter name selected from the library documentation.
    let mut remaining = roles.to_vec();
    let mut values = vec![];
    for param in params.split(',') {
        let param = param.trim();
        let key = param
            .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .next()
            .unwrap();
        let ty = param[..param.len() - key.len()]
            .split_whitespace()
            .collect::<String>();
        let index = remaining
            .iter()
            .position(|(hint, expected, _)| ty == *expected && (hint.is_empty() || *hint == key))
            .with_context(|| format!("cannot match {name} argument {param}"))?;
        ensure!(ident(key), "expected named parameter");
        values.push(remaining.remove(index).2);
    }
    ensure!(remaining.is_empty(), "missing arguments for {name}");
    Ok(format!("{name}({})", values.join(", ")))
}

impl Binding {
    fn code(&self, header: &str, implementation: &str) -> Result<String> {
        ensure!(
            self.release == "free",
            "only free-owned buffers are supported"
        );
        ensure!(
            ident(&self.record) && ident(implementation),
            "invalid type or implementation macro"
        );
        let fields = header
            .split("typedef struct")
            .find_map(|decl| {
                let (body, tail) = decl.trim().strip_prefix('{')?.split_once('}')?;
                (tail.split(';').next()?.trim() == self.record).then_some(body)
            })
            .context("expected a declared image descriptor")?;
        let mut init = vec![];
        let mut members = BTreeMap::from([
            (self.width.as_str(), "width"),
            (self.height.as_str(), "height"),
            (self.channels.as_str(), "3"),
        ]);
        ensure!(
            members.len() == 3,
            "descriptor roles must use different members"
        );
        for field in fields.split(';').map(str::trim).filter(|s| !s.is_empty()) {
            let (ty, name) = field
                .rsplit_once(char::is_whitespace)
                .context("invalid record field")?;
            let value = members.remove(name).unwrap_or("0");
            ensure!(
                ident(name)
                    && (matches!(ty.trim(), "unsigned int" | "int" | "uint32_t")
                        || matches!(value, "3" | "0")
                            && matches!(ty.trim(), "unsigned char" | "uint8_t")),
                "unsupported descriptor field {field}"
            );
            init.push(format!(".{name} = {value}"));
        }
        ensure!(
            members.is_empty(),
            "missing descriptor members {:?}",
            members.keys()
        );
        let encode = call(
            header,
            &self.encode,
            &[
                ("", "constvoid*", "pixels"),
                ("", &format!("const{}*", self.record), "&description"),
                ("", "int*", "length"),
            ],
        )?;
        ensure!(
            ident(&self.size_parameter)
                && ident(&self.channels_parameter)
                && self.size_parameter != self.channels_parameter,
            "use distinct decode parameter names"
        );
        let decode = call(
            header,
            &self.decode,
            &[
                ("", "constvoid*", "bytes"),
                (&self.size_parameter, "int", "length"),
                ("", &format!("{}*", self.record), "&decoded"),
                (&self.channels_parameter, "int", "3"),
            ],
        )?;
        Ok(CODE
            .replace("@implementation@", implementation)
            .replace("@record@", &self.record)
            .replace("@fields@", &init.join(", "))
            .replace("@encode@", &encode)
            .replace("@decode@", &decode)
            .replace("@width@", &self.width)
            .replace("@height@", &self.height)
            .replace("@channels@", &self.channels))
    }
}

fn compile(dir: &Path, sdk: &Path, code: &str, probe: bool) -> Result<()> {
    fs::write(dir.join("codec.c"), code)?;
    let mut cc = Command::new("cc");
    cc.current_dir(dir)
        .arg("-I")
        .arg(sdk.join("include"))
        .args(["-std=c11", "-O2", "-Werror", "codec.c"]);
    if probe {
        cc.args(["-DHUSHC_PROBE", "-o", "probe"]);
    } else {
        cc.args(["-c", "-o", "codec.o"]);
    }
    native::command(&mut cc)?;
    if probe {
        let child = Command::new(dir.join("probe"))
            .current_dir(dir)
            .env_clear()
            .stderr(Stdio::piped())
            .spawn()?;
        native::finish(child, 5).context("RGB round-trip or output bound check failed")?;
    }
    Ok(())
}
impl Lock {
    pub(super) fn link(
        &self,
        dir: &Path,
        notices: &mut String,
        link: &mut Vec<String>,
    ) -> Result<()> {
        compile(dir, &self.sdk, &self.code, false)?;
        link.push("codec.o".into());
        packages::link(&self.sdk, &[], link, notices)
    }
}

fn public_api(text: &str) -> Result<(&str, &str)> {
    let directive = text
        .lines()
        .find(|l| l.starts_with("#ifdef ") && l.trim_end().ends_with("_IMPLEMENTATION"))
        .context("missing implementation guard")?;
    let declarations = text.split_once(directive).unwrap().0;
    let first = declarations
        .find("typedef struct")
        .context("missing descriptor")?;
    let start = declarations[..first].rfind("/*").unwrap_or(first);
    let end = declarations.rfind(';').context("missing functions")?;
    ensure!(
        end >= first && end - start < 8000,
        "unsupported header size"
    );
    Ok((&declarations[start..=end], directive[7..].trim()))
}

impl Compiler {
    pub(super) fn discover(&mut self, text: &str, previous: Option<Lock>) -> Result<Lock> {
        let sources: Vec<Source> = serde_json::from_str(SOURCES)?;
        let mut matches = sources.iter().filter(|s| {
            text.split(|c: char| !c.is_ascii_alphanumeric())
                .any(|w| w.eq_ignore_ascii_case(&s.name))
        });
        let source = matches
            .next()
            .context("name a supported single-header library in Library.md")?;
        ensure!(matches.next().is_none(), "choose one image library");
        let sdk = packages::prepare(
            &hash((&source.sha256, &source.license_sha256))?,
            &[
                "header",
                &source.source,
                &source.sha256,
                &source.license,
                &source.license_sha256,
            ],
        )?;
        let path = sdk.join("include/dependency.h");
        let raw = fs::read_to_string(&path)?;
        let (docs, implementation) = public_api(&raw)?;
        let header = native::command(Command::new("cc").args(["-x", "c", "-E", "-P"]).arg(&path))?;
        let fingerprint = hash((DISCOVER, text, SOURCES, docs, &header, CODE))?;
        self.inputs.insert("Library.md".into(), fingerprint.clone());
        let probe = |binding: &Binding| -> Result<String> {
            let code = binding.code(&header, implementation)?;
            let dir = tempfile::tempdir()?;
            compile(dir.path(), &sdk, &code, true)?;
            Ok(code)
        };
        let mut cached = previous.filter(|p| p.fingerprint == fingerprint);
        let input = format!("{text}\n\n{docs}");
        let mut question = input.clone();
        for attempt in 0..3 {
            let candidate = if let Some(saved) = cached.take() {
                self.event("Rechecking discovered binding");
                Ok(saved.binding)
            } else {
                ensure!(
                    self.bridge,
                    "use --model NAME or Hush for binding discovery"
                );
                self.event(format!(
                    "Discovering {} from header and documentation",
                    source.name
                ));
                structured::decode::<Binding>(
                    &self.request(DISCOVER, Value::String(question.clone()))?,
                )
            };
            match candidate.and_then(|b| Ok((probe(&b)?, b))) {
                Ok((code, binding)) => {
                    let operation = format!("{}.{}", source.name, binding.encode);
                    self.event(format!("Verified {operation} on three RGB images"));
                    return Ok(Lock {
                        fingerprint,
                        operation,
                        binding,
                        sdk,
                        code,
                    });
                }
                Err(e) if attempt < 2 && self.bridge && !self.offline => {
                    question = format!(
                        "{input}\nPrevious binding rejected: {}. Correct the complete JSON object.",
                        e.to_string().chars().take(320).collect::<String>()
                    );
                }
                Err(e) => return Err(e.context("binding discovery failed")),
            }
        }
        unreachable!()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_declared_abi_can_be_emitted() -> Result<()> {
        let api = "void *pack(int n, const void *src);";
        let roles = [("", "constvoid*", "frame"), ("", "int", "size")];
        assert_eq!(call(api, "pack", &roles)?, "pack(size, frame)");
        for bad in ["pack2", "pack(); exit(0);", "free", "pack\n"] {
            assert!(call(api, bad, &roles).is_err());
        }
        for bad in [
            "void *pack(int *n, const void *src);",
            "void *pack(int n, void *src);",
            "int pack(int n, const void *src);",
            "void *pack(int n);",
        ] {
            assert!(call(bad, "pack", &roles).is_err());
        }
        let hints = [("b", "int", "height"), ("a", "int", "width")];
        assert_eq!(
            call("void *f(int a,int b);", "f", &hints)?,
            "f(width, height)"
        );
        assert!(call("void *f(int x,int b);", "f", &hints).is_err());
        Ok(())
    }

    #[test]
    fn header_context_omits_implementation() -> Result<()> {
        let (docs, guard) = public_api(
            "/* API */\ntypedef struct { int n; } D;\nvoid *pack(D *d);\n#ifdef SAMPLE_IMPLEMENTATION\nprivate code\n#endif",
        )?;
        assert_eq!(guard, "SAMPLE_IMPLEMENTATION");
        assert!(docs.starts_with("/* API */") && docs.ends_with("void *pack(D *d);"));
        assert!(public_api("no declarations").is_err());
        Ok(())
    }
}
