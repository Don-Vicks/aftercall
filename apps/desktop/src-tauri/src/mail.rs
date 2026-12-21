//! Mail: a recap sent from the person's own Mail account on this Mac.
//!
//! Aftercall asks Mail (through `osascript` and Apple events) to make an outgoing message and
//! send it. The recap goes from the person's own address, through their own mail provider: no
//! Aftercall server sees it. macOS asks once whether Aftercall may control Mail; until the
//! person allows it, sending is refused and says where to allow it.
//!
//! The addresses, subject and text are handed to the script as arguments, never written into
//! its source, so nothing in a recap can change what the script does.

use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The first send waits on macOS's "control Mail" prompt; past this, it is given up.
pub const SEND_TIMEOUT: Duration = Duration::from_secs(120);
/// More than this many addresses isn't a recap to the people on a call.
pub const MAX_RECIPIENTS: usize = 20;
/// A recap is a few kilobytes; this is far past any real one.
pub const TEXT_MAX: usize = 100_000;

const SCRIPT: &str = r#"on run argv
  set theTo to item 1 of argv
  set theSubject to item 2 of argv
  set theBody to item 3 of argv
  tell application "Mail"
    if (count of accounts) is 0 then return "no account"
    set m to make new outgoing message with properties {subject:theSubject, content:theBody, visible:false}
    tell m
      repeat with a in (paragraphs of theTo)
        make new to recipient at end of to recipients with properties {address:(contents of a)}
      end repeat
    end tell
    if (send m) then return "sent"
    return "not sent"
  end tell
end run"#;

/// One plain address: something@domain.tld, no spaces, quotes, brackets or line breaks.
fn plain_address(a: &str) -> bool {
    let Some((local, domain)) = a.split_once('@') else { return false };
    let ok = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic() && !b"\"<>(),;:[]\\@".contains(&b));
    a.len() <= 254 && ok(local) && ok(domain) && domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

/// The addresses as Mail is given them, one per line: commas or semicolons between them, spaces trimmed.
pub fn check_recipients(to: &str) -> Result<String, String> {
    let list: Vec<&str> = to.split([',', ';']).map(str::trim).filter(|a| !a.is_empty()).collect();
    if list.is_empty() {
        return Err("Add the address the recap goes to first.".into());
    }
    if list.len() > MAX_RECIPIENTS {
        return Err(format!("A recap goes to at most {MAX_RECIPIENTS} addresses."));
    }
    if let Some(bad) = list.iter().find(|a| !plain_address(a)) {
        return Err(format!("“{bad}” isn't an email address Mail can send to."));
    }
    Ok(list.join("\n"))
}

/// Plain words for what went wrong, from the script's answer or its error.
pub fn outcome(answer: &str, error: &str) -> Result<(), String> {
    match answer.trim() {
        "sent" => return Ok(()),
        "no account" => return Err("Mail has no account set up on this Mac. Add one in Mail, or use Draft in Mail.".into()),
        "not sent" => return Err("Mail didn't send the recap. Check Mail's Outbox, or use Draft in Mail.".into()),
        _ => {}
    }
    if error.contains("-1743") {
        return Err("Aftercall isn't allowed to control Mail. Allow it in System Settings → Privacy & Security → Automation, then try again.".into());
    }
    if error.contains("-1712") {
        return Err("Mail didn't answer in time. Open Mail, then try again.".into());
    }
    let line = error.lines().find(|l| !l.trim().is_empty()).unwrap_or("no answer from Mail").trim();
    Err(format!("Mail couldn't send the recap ({line}). Use Draft in Mail instead."))
}

/// Sends the recap from the person's own Mail account. Blocks until Mail answers; run it off the main thread.
pub fn send(to: &str, subject: &str, text: &str) -> Result<(), String> {
    let to = check_recipients(to)?;
    if text.len() > TEXT_MAX || subject.len() > 1_000 {
        return Err("This recap is too long to send from Mail.".into());
    }
    let mut child = Command::new("/usr/bin/osascript")
        .args(["-e", SCRIPT, &to, subject.trim(), text])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Couldn't ask Mail to send it ({e})."))?;
    let started = Instant::now();
    loop {
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            break;
        }
        if started.elapsed() > SEND_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Mail didn't answer within two minutes. Check Mail, then try again.".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let (mut out, mut err) = (String::new(), String::new());
    if let Some(mut o) = child.stdout.take() {
        let _ = o.read_to_string(&mut out);
    }
    if let Some(mut e) = child.stderr.take() {
        let _ = e.read_to_string(&mut err);
    }
    outcome(&out, &err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_plain_addresses_one_per_line() {
        assert_eq!(check_recipients(" ada@example.com, bo@acme.co ; ").unwrap(), "ada@example.com\nbo@acme.co");
    }

    #[test]
    fn refuses_what_isnt_a_plain_address() {
        for bad in ["", "ada", "ada@", "@x.com", "ada@localhost", "a b@x.com", "\"x\"@x.com", "Ada <ada@x.com>", "ada@x.com\nbcc@evil.com", "a@x.com@y.com", "ada@.com"] {
            assert!(check_recipients(bad).is_err(), "{bad:?}");
        }
        let many = (0..=MAX_RECIPIENTS).map(|i| format!("p{i}@x.com")).collect::<Vec<_>>().join(",");
        assert!(check_recipients(&many).is_err());
    }

    #[test]
    fn says_what_went_wrong_in_plain_words() {
        assert!(outcome("sent\n", "").is_ok());
        assert!(outcome("no account", "").unwrap_err().contains("no account set up"));
        assert!(outcome("not sent", "").unwrap_err().contains("Outbox"));
        assert!(outcome("", "execution error: Not authorized to send Apple events to Mail. (-1743)").unwrap_err().contains("Automation"));
        assert!(outcome("", "execution error: Mail got an error: AppleEvent timed out. (-1712)").unwrap_err().contains("in time"));
        assert!(outcome("", "\n237:240: something odd (-2700)\n").unwrap_err().contains("something odd"));
    }

    #[test]
    fn the_recap_is_an_argument_not_part_of_the_script() {
        // What a recap says can't end the script's strings or add commands: the script never names it.
        assert!(!SCRIPT.contains("{{") && SCRIPT.contains("item 3 of argv"));
    }
}
