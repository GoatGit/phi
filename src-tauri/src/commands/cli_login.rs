//! Explicit read-only status probes. No raw command output crosses IPC or enters logs.
use super::misc::run_detected_tool_command_with_timeout;
use std::time::Duration;

const STATUS_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(serde::Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum LoginTool {
    Claude,
    Codex,
}

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum LoginState {
    SignedIn,
    SignedOut,
    Unknown,
}

fn classify(tool: LoginTool, success: bool, stdout: &[u8], stderr: &[u8]) -> LoginState {
    use LoginState::*;
    match tool {
        LoginTool::Claude => {
            #[derive(serde::Deserialize)]
            struct Status {
                #[serde(rename = "loggedIn")]
                logged_in: bool,
            }
            match serde_json::from_slice::<Status>(stdout) {
                Ok(status) if status.logged_in && success => SignedIn,
                Ok(status) if !status.logged_in => SignedOut,
                _ => Unknown,
            }
        }
        LoginTool::Codex => {
            for stream in [stdout, stderr] {
                for line in stream.split(|b| *b == b'\n').map(|line| line.trim_ascii()) {
                    if success
                        && (line == b"Logged in"
                            || line.starts_with(b"Logged in using ")
                            || line.starts_with(b"Logged in with "))
                    {
                        return SignedIn;
                    }
                    if !success && line == b"Not logged in" {
                        return SignedOut;
                    }
                }
            }
            Unknown
        }
    }
}

fn probe(tool: LoginTool) -> LoginState {
    let Some(home) = dirs::home_dir() else {
        return LoginState::Unknown;
    };
    let (name, args): (&str, &[&str]) = match tool {
        LoginTool::Claude => ("claude", &["auth", "status", "--json"]),
        LoginTool::Codex => ("codex", &["login", "status"]),
    };
    match run_detected_tool_command_with_timeout(name, args, Some(STATUS_TIMEOUT), &[], &home) {
        Ok(output) => classify(
            tool,
            output.status.success(),
            &output.stdout,
            &output.stderr,
        ),
        Err(e) => {
            log::debug!("[cli_login] probe failed tool={name}: {e}");
            LoginState::Unknown
        }
    }
}

#[tauri::command]
pub async fn get_cli_login_state(tool: LoginTool) -> LoginState {
    tokio::task::spawn_blocking(move || probe(tool))
        .await
        .unwrap_or(LoginState::Unknown)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn extracts_only_confirmed_status() {
        use LoginState::*;
        use LoginTool::*;
        assert_eq!(
            classify(Claude, true, br#"{"loggedIn":true,"email":"example"}"#, b""),
            SignedIn
        );
        assert_eq!(
            classify(Claude, false, br#"{"loggedIn":false}"#, b""),
            SignedOut
        );
        assert_eq!(classify(Claude, true, b"{}", b""), Unknown);
        assert_eq!(
            classify(Codex, true, b"", b"Logged in using an API key - example"),
            SignedIn
        );
        assert_eq!(classify(Codex, false, b"", b"Not logged in\n"), SignedOut);
        assert_eq!(
            classify(Codex, false, b"", b"invalid configuration"),
            Unknown
        );
        assert_eq!(classify(Codex, true, b"Help: login status", b""), Unknown);
        assert!(serde_json::from_str::<LoginTool>(r#""other""#).is_err());
    }
    #[test]
    #[ignore = "requires explicitly configured local tools"]
    fn installed_login_commands() {
        for tool in [LoginTool::Claude, LoginTool::Codex] {
            assert_ne!(probe(tool), LoginState::Unknown)
        }
    }
}
