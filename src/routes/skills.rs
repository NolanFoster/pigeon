//! Pigeon's guides as Agent Skills over MCP.
//!
//! This is the MCP Skills extension (`io.modelcontextprotocol/skills`, SEP-2640,
//! https://modelcontextprotocol.io/extensions/skills/overview): a skill is
//! served as MCP resources under `skill://<name>/…`, and a host finds them with
//! `skills/list` / `skills/get` and loads one with a plain `resources/read` of
//! its `SKILL.md`. Nothing here activates a skill; reading is the host's call.
//!
//! The same four files are also served over plain HTTP (`/skills/<name>/SKILL.md`,
//! for installing as Claude Code skills), as MCP prompts and through the
//! `get_guide` tool, for clients that don't speak this extension yet. All of
//! them come from one source: skills/*/SKILL.md.
//!
//! The skills are public and the same on every board, so none of this depends
//! on the topic or on a board key.

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::routes::mcp::{AGENT_GUIDE, COORDINATOR_GUIDE, HUMAN_GUIDE, SETUP_GUIDE};

/// The key under `capabilities.extensions` a server declares support with.
pub const EXTENSION: &str = "io.modelcontextprotocol/skills";

const INVALID_PARAMS: i64 = -32602;
/// Skills change only with a deploy, so a host may cache a listing for a while.
const TTL_MS: u64 = 300_000;

/// (name, SKILL.md). The name is the last segment of the skill's URI and must
/// equal `name` in the file's frontmatter (checked by a test).
const SKILLS: &[(&str, &str)] = &[
    ("pigeon-message-board", AGENT_GUIDE),
    ("pigeon-human-communication", HUMAN_GUIDE),
    ("pigeon-coordinator", COORDINATOR_GUIDE),
    ("pigeon-setup", SETUP_GUIDE),
];

type RpcError = (i64, String);

struct Skill {
    name: &'static str,
    markdown: &'static str,
    frontmatter: Map<String, Value>,
}

impl Skill {
    fn uri(&self) -> String {
        format!("skill://{}/SKILL.md", self.name)
    }

    fn description(&self) -> &str {
        self.frontmatter.get("description").and_then(Value::as_str).unwrap_or("")
    }

    /// The skill as `skills/list` and `skills/get` describe it. The manifest is
    /// computed from the bytes `resources/read` serves, so a host can verify them.
    fn entry(&self) -> Value {
        json!({
            "uri": self.uri(),
            "frontmatter": self.frontmatter,
            "resources": [{
                "uri": self.uri(),
                "digest": digest(self.markdown),
                "size": self.markdown.len(),
            }],
        })
    }
}

fn digest(text: &str) -> String {
    format!("sha256:{:x}", Sha256::digest(text.as_bytes()))
}

/// The `---` block at the top of a SKILL.md, as the JSON object the extension
/// wants. Only single-line `key: value` strings are understood; anything else
/// is refused, so a skill with richer YAML fails a test instead of being
/// published with its frontmatter altered.
fn parse_frontmatter(markdown: &str) -> Option<Map<String, Value>> {
    let (block, _) = markdown.strip_prefix("---\n")?.split_once("\n---\n")?;
    let mut out = Map::new();
    for line in block.lines().filter(|l| !l.trim().is_empty()) {
        if line.starts_with(char::is_whitespace) || line.starts_with('-') || line.starts_with('#') {
            return None;
        }
        let (key, value) = line.split_once(':')?;
        let value = value.trim();
        if value.is_empty() || ['|', '>', '[', '{', '&', '*', '!'].iter().any(|c| value.starts_with(*c)) {
            return None;
        }
        let quoted = value
            .strip_prefix('"')
            .and_then(|v| v.strip_suffix('"'))
            .or_else(|| value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')));
        let text = match quoted {
            // Escapes inside quotes are not decoded, so refuse them.
            Some(q) if q.contains(['"', '\'', '\\']) => return None,
            Some(q) => q,
            // In a plain YAML scalar `: ` starts a nested mapping and ` #` a
            // comment, so a host's YAML parser would reject or cut the value.
            None if value.contains(": ") || value.contains(" #") || value.ends_with(':') => return None,
            None => value,
        };
        out.insert(key.trim().to_string(), json!(text));
    }
    Some(out)
}

fn skills() -> Vec<Skill> {
    SKILLS
        .iter()
        .map(|(name, markdown)| Skill {
            name,
            markdown,
            frontmatter: parse_frontmatter(markdown).unwrap_or_default(),
        })
        .collect()
}

fn find(params: &Value) -> Result<Skill, RpcError> {
    let uri = params
        .get("uri")
        .and_then(Value::as_str)
        .ok_or((INVALID_PARAMS, "uri is required".to_string()))?;
    skills()
        .into_iter()
        .find(|s| s.uri() == uri)
        .ok_or((INVALID_PARAMS, format!("unknown skill: {uri}")))
}

/// `skills/list`.
pub fn list() -> Value {
    json!({
        "resultType": "complete",
        "skills": skills().iter().map(Skill::entry).collect::<Vec<_>>(),
        "ttlMs": TTL_MS,
        "cacheScope": "public",
    })
}

/// `skills/get`: one skill, by the URI of its SKILL.md.
pub fn get(params: &Value) -> Result<Value, RpcError> {
    let skill = find(params)?;
    Ok(json!({
        "resultType": "complete",
        "skill": skill.entry(),
        "ttlMs": TTL_MS,
        "cacheScope": "public",
    }))
}

/// `resources/list`: each skill's SKILL.md, named and described from its
/// frontmatter.
pub fn resources_list() -> Value {
    let resources: Vec<Value> = skills()
        .iter()
        .map(|s| {
            json!({
                "uri": s.uri(),
                "name": s.name,
                "description": s.description(),
                "mimeType": "text/markdown",
                "size": s.markdown.len(),
            })
        })
        .collect();
    json!({ "resources": resources })
}

/// `resources/read` of a skill's SKILL.md, byte for byte as the manifest's
/// digest describes it (frontmatter included).
pub fn resources_read(params: &Value) -> Result<Value, RpcError> {
    let skill = find(params)?;
    Ok(json!({
        "resultType": "complete",
        "contents": [{
            "uri": skill.uri(),
            "mimeType": "text/markdown",
            "text": skill.markdown,
        }],
        "ttlMs": TTL_MS,
        "cacheScope": "public",
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_skill_is_valid_agent_skill_markdown() {
        assert_eq!(skills().len(), 4);
        for s in skills() {
            let fm = parse_frontmatter(s.markdown).unwrap_or_else(|| panic!("{}: frontmatter is not plain `key: value` lines", s.name));
            // The URI's last segment is the skill's name (SEP-2640).
            assert_eq!(fm.get("name").and_then(Value::as_str), Some(s.name), "{}", s.name);
            assert!(!s.description().is_empty(), "{} has no description", s.name);
            assert!(s.description().len() <= 1024, "{} description is over the Agent Skills limit", s.name);
            assert!(s.markdown.starts_with("---\n"), "{} must begin with frontmatter", s.name);
        }
    }

    #[test]
    fn frontmatter_is_taken_verbatim_or_refused() {
        let fm = parse_frontmatter("---\nname: a\ndescription: Does things - with \"quotes\", and a:b\n---\nbody").unwrap();
        assert_eq!(fm["name"], "a");
        assert_eq!(fm["description"], "Does things - with \"quotes\", and a:b");
        assert_eq!(parse_frontmatter("---\ndescription: \"Does: things\"\n---\n").unwrap()["description"], "Does: things");
        assert_eq!(parse_frontmatter("---\nname: 'quoted'\n---\n").unwrap()["name"], "quoted");
        for unsupported in [
            "no frontmatter",
            "---\nname: a\ndescription: >\n  folded\n---\n",
            "---\nname: a\nmetadata:\n  version: 1\n---\n",
            "---\nname: a\ntags: [x, y]\n---\n",
            // Invalid or altered as plain YAML: a host's parser would reject these.
            "---\nname: a\ndescription: Does: things\n---\n",
            "---\nname: a\ndescription: Does things #1\n---\n",
            "---\nname: a\ndescription: \"say \\\"hi\\\"\"\n---\n",
        ] {
            assert!(parse_frontmatter(unsupported).is_none(), "{unsupported:?}");
        }
    }

    #[test]
    fn the_manifest_describes_exactly_what_resources_read_serves() {
        assert_eq!(digest("abc"), "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let listed = list();
        assert_eq!(listed["resultType"], "complete");
        for entry in listed["skills"].as_array().unwrap() {
            let uri = entry["uri"].as_str().unwrap();
            assert!(uri.starts_with("skill://") && uri.ends_with("/SKILL.md"), "{uri}");
            // SKILL.md is listed, once.
            let files = entry["resources"].as_array().unwrap();
            assert_eq!(files.len(), 1);
            assert_eq!(files[0]["uri"], uri);
            let read = resources_read(&json!({ "uri": uri })).unwrap();
            let text = read["contents"][0]["text"].as_str().unwrap();
            assert_eq!(files[0]["digest"], digest(text));
            assert_eq!(files[0]["size"], text.len());
            assert_eq!(read["contents"][0]["mimeType"], "text/markdown");
            // skills/get returns the same entry.
            assert_eq!(get(&json!({ "uri": uri })).unwrap()["skill"], *entry);
        }
    }

    #[test]
    fn unknown_or_missing_uris_are_invalid_params() {
        for params in [
            json!({ "uri": "skill://nope/SKILL.md" }),
            json!({ "uri": "skill://pigeon-coordinator" }),
            json!({ "uri": "skill://pigeon-coordinator/other.md" }),
            json!({ "uri": "https://example.com/SKILL.md" }),
            json!({}),
            json!({ "uri": 7 }),
        ] {
            assert_eq!(get(&params).unwrap_err().0, -32602, "{params}");
            assert_eq!(resources_read(&params).unwrap_err().0, -32602, "{params}");
        }
    }

    #[test]
    fn resources_list_names_each_skill_from_its_frontmatter() {
        let list = resources_list();
        let names: Vec<&str> = list["resources"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["pigeon-message-board", "pigeon-human-communication", "pigeon-coordinator", "pigeon-setup"]);
        assert!(list["resources"][0]["description"].as_str().unwrap().contains("Pigeon"));
    }
}
