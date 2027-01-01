//! 路由专用应用：只接入统一路由，不进入侧栏的完整应用管理。
//!
//! 这里的事实表对照 magpie（`internal/agent/*.go`）实现：每个应用的原生配置路径、
//! 供应商块形状、激活键与还原方式。接入时写供应商块并切到它，退出时删掉供应商块、
//! 把激活键恢复成接入前的值。
//!
//! 这些应用都不支持「模式控制器」接法，也不做供应商直连：它们只经本地网关的
//! `/<app>/v1` 进入路由组。

pub mod files;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

use crate::config::get_home_dir;
use crate::error::AppError;
use files::{Format, Op};

/// 一个路由专用应用的静态描述。
#[derive(Debug, Clone, Copy)]
pub struct LocalApp {
    pub id: &'static str,
    pub label: &'static str,
    /// 本地网关的路径前缀（不含结尾 `/v1`）。
    pub ingress: &'static str,
    /// 应用原生直接消费的协议。这些应用都讲 OpenAI Chat。
    ///
    /// 目前只有单测读它：接入时协议固定按 Chat 写入，不看这里。
    #[allow(dead_code)]
    pub direct_protocol: &'static str,
}

/// 全部路由专用应用。顺序与前端流程图一致。
pub const LOCAL_APPS: [LocalApp; 20] = [
    LocalApp {
        id: "commandcode",
        label: "Command Code",
        ingress: "/commandcode",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "crush",
        label: "Crush",
        ingress: "/crush",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "droid",
        label: "Droid",
        ingress: "/droid",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "kimi",
        label: "Kimi Code",
        ingress: "/kimi",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "atomcode",
        label: "AtomCode",
        ingress: "/atomcode",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "omo",
        label: "OmO",
        ingress: "/omo",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "cursorcli",
        label: "Cursor CLI",
        ingress: "/cursorcli",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "cline",
        label: "Cline",
        ingress: "/cline",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "copilotcli",
        label: "GitHub Copilot CLI",
        ingress: "/copilotcli",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "kirocli",
        label: "Kiro CLI",
        ingress: "/kirocli",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "goose",
        label: "Goose",
        ingress: "/goose",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "aider",
        label: "Aider",
        ingress: "/aider",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "qodercli",
        label: "Qoder CLI",
        ingress: "/qodercli",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "workbuddy",
        label: "WorkBuddy / CodeBuddy",
        ingress: "/workbuddy",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "qwencode",
        label: "Qwen Code",
        ingress: "/qwencode",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "deepseekcli",
        label: "DeepSeek Harness",
        ingress: "/deepseekcli",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "kilocode",
        label: "Kilocode",
        ingress: "/kilocode",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "ampcli",
        label: "Amp",
        ingress: "/ampcli",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "auggie",
        label: "Auggie",
        ingress: "/auggie",
        direct_protocol: "openai_chat",
    },
    LocalApp {
        id: "customcli",
        label: "Custom CLI",
        ingress: "/customcli",
        direct_protocol: "openai_chat",
    },
];

/// 这些应用经本地 Chat 入口接入：Chat 直接送达，Responses / Anthropic 由网关中转。
pub const ACCEPTED_PROTOCOLS: [&str; 3] = ["openai_chat", "openai_responses", "anthropic"];

pub fn accepts_protocol(protocol: &str) -> bool {
    ACCEPTED_PROTOCOLS.contains(&protocol)
}

pub fn spec(id: &str) -> Option<&'static LocalApp> {
    LOCAL_APPS.iter().find(|spec| spec.id == id)
}

/// 已注册的路由专用应用 id。生产路径直接按常量表匹配，这里给单测做同步校验。
#[cfg(test)]
pub fn ids() -> impl Iterator<Item = &'static str> {
    LOCAL_APPS.iter().map(|spec| spec.id)
}

pub fn provider_id(id: &str) -> String {
    format!("phi-route-{id}")
}

/// 应用接入产生的供应商行 id（与托管应用的 `apps::provider_id` 同形）。
#[allow(dead_code)]
pub fn is_gateway_provider_id(id: &str) -> bool {
    id.starts_with("phi-route-")
}

/// 一份按文件分组的写入计划。
#[derive(Debug, Clone, PartialEq)]
pub struct FilePlan {
    pub path: PathBuf,
    pub format: Format,
    pub ops: Vec<Op>,
}

/// 接入、还原与刷新共用的一份计划。
#[derive(Debug, Clone, PartialEq)]
pub struct LocalPlan {
    /// 供应商行的原生配置（存进数据库，供界面展示与凭据展示）。
    pub settings: Value,
    /// 写入供应商块。
    pub provider: Vec<FilePlan>,
    /// 把应用切到该供应商（需要还原的键）。
    pub activate: Vec<FilePlan>,
    /// 退出路由时删除供应商块。
    pub remove: Vec<FilePlan>,
}

/// 接入前需要还原的值。`value` 为 None 表示这个键原来不存在。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedValue {
    pub file: String,
    pub path: Vec<String>,
    pub value: Option<Value>,
}

fn env_abs(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

fn config_root(home: &Path) -> PathBuf {
    if let Some(dir) = env_abs("XDG_CONFIG_HOME") {
        return dir;
    }
    #[cfg(target_os = "macos")]
    {
        home.join("Library").join("Application Support")
    }
    #[cfg(not(target_os = "macos"))]
    {
        home.join(".config")
    }
}

fn data_root(home: &Path) -> PathBuf {
    if let Some(dir) = env_abs("XDG_DATA_HOME") {
        return dir;
    }
    home.join(".local").join("share")
}

/// 计划里出现的所有文件（用于界面展示与测试）。
#[allow(dead_code)]
pub fn plan_files(plan: &LocalPlan) -> Vec<&Path> {
    plan.provider
        .iter()
        .chain(plan.activate.iter())
        .chain(plan.remove.iter())
        .map(|file| file.path.as_path())
        .collect()
}

pub fn plan(
    id: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> Result<LocalPlan, AppError> {
    plan_in(&get_home_dir(), id, base_url, api_key, models)
}

/// `plan` 的可测试版本：配置全部落在给定的 home 下。
pub fn plan_in(
    home: &Path,
    id: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> Result<LocalPlan, AppError> {
    let spec = spec(id).ok_or_else(|| AppError::InvalidInput(format!("{id} 不是路由专用应用")))?;
    let provider = provider_id(spec.id);
    // 还原计划不需要模型名单；接入前的 `models` 校验在 attach 里做。
    Ok(match spec.id {
        "commandcode" => commandcode_plan(home, &provider, base_url, api_key, models),
        "crush" => crush_plan(home, &provider, base_url, api_key, models),
        "droid" => droid_plan(home, &provider, base_url, api_key, models),
        "kimi" => kimi_plan(home, &provider, base_url, api_key, models),
        "atomcode" => atomcode_plan(home, &provider, base_url, api_key, models),
        "omo" => omo_plan(home, &provider, base_url, api_key, models),
        "cursorcli" => cursorcli_plan(home, &provider, base_url, api_key, models),
        "cline" => cline_plan(home, &provider, base_url, api_key, models),
        "copilotcli" => copilotcli_plan(home, &provider, base_url, api_key, models),
        "kirocli" => kirocli_plan(home, &provider, base_url, api_key, models),
        "goose" => goose_plan(home, &provider, base_url, api_key, models),
        "aider" => aider_plan(home, &provider, base_url, api_key, models),
        "qodercli" => json_provider_plan(
            home.join(".qoder").join("phi-provider.json"),
            &provider,
            base_url,
            api_key,
            models,
        ),
        "workbuddy" => json_provider_plan(
            home.join(".codebuddy").join("settings.json"),
            &provider,
            base_url,
            api_key,
            models,
        ),
        "qwencode" => json_provider_plan(
            home.join(".qwen").join("settings.json"),
            &provider,
            base_url,
            api_key,
            models,
        ),
        "deepseekcli" => json_provider_plan(
            home.join(".deepseek").join("config.json"),
            &provider,
            base_url,
            api_key,
            models,
        ),
        "kilocode" => json_provider_plan(
            home.join(".kilocode").join("phi-provider.json"),
            &provider,
            base_url,
            api_key,
            models,
        ),
        "ampcli" => json_provider_plan(
            config_root(home).join("amp").join("settings.json"),
            &provider,
            base_url,
            api_key,
            models,
        ),
        "auggie" => json_provider_plan(
            home.join(".augment").join("settings.json"),
            &provider,
            base_url,
            api_key,
            models,
        ),
        "customcli" => customcli_plan(home, &provider, base_url, api_key, models),
        _ => unreachable!("registry and planners match"),
    })
}

fn model_list(models: &[String]) -> Vec<Value> {
    models
        .iter()
        .map(|model| json!({ "id": model, "name": model }))
        .collect()
}

fn settings_summary(base_url: &str, api_key: &str, models: &[String]) -> Value {
    json!({
        "base_url": base_url,
        "api_key": api_key,
        "models": models,
    })
}

fn first_model(models: &[String]) -> String {
    models.first().cloned().unwrap_or_default()
}

/// Command Code：`providers.json` 里一行供应商，`settings.json` 记住 provider/model。
fn commandcode_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = home.join(".commandcode");
    let mut published = Map::new();
    for model in models {
        published.insert(model.clone(), json!({ "name": model }));
    }
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: dir.join("providers.json"),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["provider".into(), provider.into()],
                value: json!({
                    "name": "PHI",
                    "api": "openai-completions",
                    "baseURL": base_url,
                    "apiKey": api_key,
                    "models": published,
                }),
            }],
        }],
        activate: vec![FilePlan {
            path: dir.join("settings.json"),
            format: Format::Json,
            ops: vec![
                Op::Set {
                    path: vec!["model".into()],
                    value: json!(format!("{provider}/{}", first_model(models))),
                },
                Op::Set {
                    path: vec!["modelProvider".into()],
                    value: json!(provider),
                },
            ],
        }],
        remove: vec![FilePlan {
            path: dir.join("providers.json"),
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["provider".into(), provider.into()],
            }],
        }],
    }
}

/// Crush：`crush.json` 里一行供应商，选中的模型写在自己的数据文件里。
fn crush_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let config = if cfg!(windows) {
        // Crush 在 Windows 上把配置和数据都放在 %LOCALAPPDATA%\crush。
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"))
            .join("crush")
            .join("crush.json")
    } else {
        config_root(home).join("crush").join("crush.json")
    };
    let data = if cfg!(windows) {
        config.clone()
    } else {
        data_root(home).join("crush").join("crush.json")
    };
    let published: Vec<Value> = models
        .iter()
        .map(|model| {
            json!({
                "id": model,
                "name": model,
                "context_window": 200000,
                "default_max_tokens": 16384,
                "can_reason": false,
            })
        })
        .collect();
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: config.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["providers".into(), provider.into()],
                value: json!({
                    "type": "openai",
                    "name": "PHI",
                    "base_url": base_url,
                    "api_key": api_key,
                    "models": published,
                }),
            }],
        }],
        activate: vec![FilePlan {
            path: data,
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["models".into(), "large".into()],
                value: json!({
                    "provider": provider,
                    "model": first_model(models),
                }),
            }],
        }],
        remove: vec![FilePlan {
            path: config,
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["providers".into(), provider.into()],
            }],
        }],
    }
}

/// Droid：`customModels` 数组里每个模型一项，默认模型指向其中一项。
fn droid_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = env_abs("FACTORY_HOME_OVERRIDE")
        .unwrap_or_else(|| home.to_path_buf())
        .join(".factory");
    let prefix = format!("custom:{provider}/");
    let mut ops = Vec::new();
    for model in models {
        ops.push(Op::UpsertArrayItem {
            path: vec!["customModels".into()],
            field: "id".into(),
            value: json!({
                "model": model,
                "id": format!("{prefix}{model}"),
                "displayName": model,
                "baseUrl": base_url,
                "apiKey": api_key,
                "provider": "generic-chat-completion-api",
                "noImageSupport": true,
            }),
        });
    }
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: dir.join("settings.json"),
            format: Format::Json,
            ops,
        }],
        activate: vec![FilePlan {
            path: dir.join("settings.json"),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["sessionDefaultSettings".into(), "model".into()],
                value: json!(format!("{prefix}{}", first_model(models))),
            }],
        }],
        remove: vec![FilePlan {
            path: dir.join("settings.json"),
            format: Format::Json,
            ops: vec![Op::RemoveArrayItems {
                path: vec!["customModels".into()],
                field_prefix: prefix,
            }],
        }],
    }
}

/// Kimi Code：一张 provider 表 + 每个模型一张 `[models."<provider>/<model>"]`。
fn kimi_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = if let Some(dir) = env_abs("KIMI_CODE_HOME") {
        dir
    } else if home.join(".kimi-code").exists() {
        home.join(".kimi-code")
    } else if let Some(dir) = env_abs("KIMI_SHARE_DIR") {
        dir
    } else if home.join(".kimi").exists() {
        home.join(".kimi")
    } else {
        home.join(".kimi-code")
    };
    let path = dir.join("config.toml");
    let mut ops = vec![Op::SetTable {
        table: vec!["providers".into(), provider.into()],
        entries: vec![
            ("type".into(), json!("kimi")),
            ("base_url".into(), json!(base_url)),
            ("api_key".into(), json!(api_key)),
        ],
    }];
    for model in models {
        ops.push(Op::SetTable {
            table: vec!["models".into(), format!("{provider}/{model}")],
            entries: vec![
                ("provider".into(), json!(provider)),
                ("model".into(), json!(model)),
                ("max_context_size".into(), json!(128000)),
            ],
        });
    }
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: path.clone(),
            format: Format::Toml,
            ops,
        }],
        activate: vec![FilePlan {
            path: path.clone(),
            format: Format::Toml,
            ops: vec![Op::Set {
                path: vec!["default_model".into()],
                value: json!(format!("{provider}/{}", first_model(models))),
            }],
        }],
        remove: vec![FilePlan {
            path,
            format: Format::Toml,
            ops: vec![
                Op::DeleteTablesUnder {
                    root: "models".into(),
                    prefix: format!("{provider}/"),
                },
                Op::DeleteTable {
                    table: vec!["providers".into(), provider.into()],
                },
            ],
        }],
    }
}

/// AtomCode：一张 provider account 表 + 每个模型一张 model 表。
fn atomcode_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = env_abs("ATOMCODE_HOME").unwrap_or_else(|| home.join(".atomcode"));
    let path = dir.join("config.toml");
    let mut ops = vec![Op::SetTable {
        table: vec!["provider_accounts".into(), provider.into()],
        entries: vec![
            ("provider".into(), json!("openai-compatible")),
            ("base_url".into(), json!(base_url)),
            ("api_key".into(), json!(api_key)),
        ],
    }];
    for model in models {
        ops.push(Op::SetTable {
            table: vec!["models".into(), format!("{provider}/{model}")],
            entries: vec![
                ("account".into(), json!(provider)),
                ("model".into(), json!(model)),
                ("context_window".into(), json!(128000)),
                ("supports_vision".into(), json!(false)),
            ],
        });
    }
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: path.clone(),
            format: Format::Toml,
            ops,
        }],
        activate: vec![FilePlan {
            path: path.clone(),
            format: Format::Toml,
            ops: vec![
                Op::Set {
                    path: vec!["default_provider".into()],
                    value: json!(provider),
                },
                Op::Set {
                    path: vec!["default_model".into()],
                    value: json!(format!("{provider}/{}", first_model(models))),
                },
            ],
        }],
        remove: vec![FilePlan {
            path,
            format: Format::Toml,
            ops: vec![
                Op::DeleteTablesUnder {
                    root: "models".into(),
                    prefix: format!("{provider}/"),
                },
                Op::DeleteTable {
                    table: vec!["provider_accounts".into(), provider.into()],
                },
            ],
        }],
    }
}

/// OmO：Pi 的分支，`models.json` 一行供应商，`settings.json` 记住默认模型。
fn omo_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = env_abs("OMO_CODING_AGENT_DIR")
        .or_else(|| env_abs("SENPI_CODING_AGENT_DIR"))
        .unwrap_or_else(|| home.join(".omo").join("agent"));
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: dir.join("models.json"),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["providers".into(), provider.into()],
                value: json!({
                    "name": "PHI",
                    "baseUrl": base_url,
                    "api": "openai-completions",
                    "apiKey": api_key,
                    "models": model_list(models),
                }),
            }],
        }],
        activate: vec![FilePlan {
            path: dir.join("settings.json"),
            format: Format::Json,
            ops: vec![
                Op::Set {
                    path: vec!["defaultProvider".into()],
                    value: json!(provider),
                },
                Op::Set {
                    path: vec!["defaultModel".into()],
                    value: json!(first_model(models)),
                },
            ],
        }],
        remove: vec![FilePlan {
            path: dir.join("models.json"),
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["providers".into(), provider.into()],
            }],
        }],
    }
}

/// Cursor CLI：写入 `~/.cursor/phi-provider.json` 供应商块（不影响原生 Cursor 登录态）。
fn cursorcli_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = home.join(".cursor");
    let path = dir.join("phi-provider.json");
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["providers".into(), provider.into()],
                value: json!({
                    "name": "PHI",
                    "baseUrl": base_url,
                    "apiKey": api_key,
                    "models": model_list(models),
                }),
            }],
        }],
        activate: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![
                Op::Set {
                    path: vec!["activeProvider".into()],
                    value: json!(provider),
                },
                Op::Set {
                    path: vec!["activeModel".into()],
                    value: json!(first_model(models)),
                },
            ],
        }],
        remove: vec![FilePlan {
            path,
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["providers".into(), provider.into()],
            }],
        }],
    }
}

/// Cline：写入 `~/.cline/data/globalState.json` 与 `secrets.json`，使用 OpenAI 兼容模式。
fn cline_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = home.join(".cline").join("data");
    let state_path = dir.join("globalState.json");
    let secrets_path = dir.join("secrets.json");
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: state_path.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["phiProviders".into(), provider.into()],
                value: json!({
                    "baseUrl": base_url,
                    "models": models,
                }),
            }],
        }],
        activate: vec![
            FilePlan {
                path: state_path.clone(),
                format: Format::Json,
                ops: vec![
                    Op::Set {
                        path: vec!["apiProvider".into()],
                        value: json!("openai"),
                    },
                    Op::Set {
                        path: vec!["openAiBaseUrl".into()],
                        value: json!(base_url),
                    },
                    Op::Set {
                        path: vec!["openAiModelId".into()],
                        value: json!(first_model(models)),
                    },
                ],
            },
            FilePlan {
                path: secrets_path,
                format: Format::Json,
                ops: vec![Op::Set {
                    path: vec!["openAiApiKey".into()],
                    value: json!(api_key),
                }],
            },
        ],
        remove: vec![FilePlan {
            path: state_path,
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["phiProviders".into(), provider.into()],
            }],
        }],
    }
}

/// GitHub Copilot CLI：写入 `~/.copilot/config.json` BYOK OpenAI 兼容供应商配置。
fn copilotcli_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = home.join(".copilot");
    let path = dir.join("config.json");
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["providers".into(), provider.into()],
                value: json!({
                    "type": "openai",
                    "name": "PHI",
                    "base_url": base_url,
                    "api_key": api_key,
                    "models": model_list(models),
                }),
            }],
        }],
        activate: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![
                Op::Set {
                    path: vec!["provider".into()],
                    value: json!(provider),
                },
                Op::Set {
                    path: vec!["model".into()],
                    value: json!(first_model(models)),
                },
            ],
        }],
        remove: vec![FilePlan {
            path,
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["providers".into(), provider.into()],
            }],
        }],
    }
}

/// Kiro CLI：写入 `~/.kiro/settings/cli.json` 供应商块。
fn kirocli_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = home.join(".kiro").join("settings");
    let path = dir.join("cli.json");
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["providers".into(), provider.into()],
                value: json!({
                    "name": "PHI",
                    "baseUrl": base_url,
                    "apiKey": api_key,
                    "models": model_list(models),
                }),
            }],
        }],
        activate: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![
                Op::Set {
                    path: vec!["activeProvider".into()],
                    value: json!(provider),
                },
                Op::Set {
                    path: vec!["chat.defaultModel".into()],
                    value: json!(first_model(models)),
                },
            ],
        }],
        remove: vec![FilePlan {
            path,
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["providers".into(), provider.into()],
            }],
        }],
    }
}

/// Goose：按 Goose 原生 custom_providers JSON 规范写入 `~/.config/goose/custom_providers/<provider>.json`。
fn goose_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let path = config_root(home)
        .join("goose")
        .join("custom_providers")
        .join(format!("{provider}.json"));
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![
                Op::Set {
                    path: vec!["name".into()],
                    value: json!(provider),
                },
                Op::Set {
                    path: vec!["engine".into()],
                    value: json!("openai"),
                },
                Op::Set {
                    path: vec!["display_name".into()],
                    value: json!("PHI"),
                },
                Op::Set {
                    path: vec!["api_key_env".into()],
                    value: json!("OPENAI_API_KEY"),
                },
                Op::Set {
                    path: vec!["base_url".into()],
                    value: json!(base_url),
                },
                Op::Set {
                    path: vec!["api_key".into()],
                    value: json!(api_key),
                },
                Op::Set {
                    path: vec!["models".into()],
                    value: json!(model_list(models)),
                },
            ],
        }],
        activate: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["default_model".into()],
                value: json!(first_model(models)),
            }],
        }],
        remove: vec![FilePlan {
            path,
            format: Format::Json,
            ops: vec![
                Op::Delete {
                    path: vec!["base_url".into()],
                },
                Op::Delete {
                    path: vec!["api_key".into()],
                },
            ],
        }],
    }
}

/// Aider：写入 `~/.aider/phi-provider.json`（保留用户现有 `~/.aider.conf.yml`）。
fn aider_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = home.join(".aider");
    let path = dir.join("phi-provider.json");
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["providers".into(), provider.into()],
                value: json!({
                    "openai_api_base": base_url,
                    "openai_api_key": api_key,
                    "models": models,
                }),
            }],
        }],
        activate: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![
                Op::Set {
                    path: vec!["activeProvider".into()],
                    value: json!(provider),
                },
                Op::Set {
                    path: vec!["model".into()],
                    value: json!(format!("openai/{}", first_model(models))),
                },
            ],
        }],
        remove: vec![FilePlan {
            path,
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["providers".into(), provider.into()],
            }],
        }],
    }
}

/// 通用 JSON 供应商配置写入器（保留用户已有配置，仅写 `providers.<id>` 与激活键）。
fn json_provider_plan(
    path: PathBuf,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["providers".into(), provider.into()],
                value: json!({
                    "name": "PHI",
                    "type": "openai",
                    "base_url": base_url,
                    "api_key": api_key,
                    "models": model_list(models),
                }),
            }],
        }],
        activate: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![
                Op::Set {
                    path: vec!["activeProvider".into()],
                    value: json!(provider),
                },
                Op::Set {
                    path: vec!["model".into()],
                    value: json!(first_model(models)),
                },
            ],
        }],
        remove: vec![FilePlan {
            path,
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["providers".into(), provider.into()],
            }],
        }],
    }
}

/// 通用自定义 CLI（环境变量接入）：写入 `~/.phi/custom-cli.json`，方便 Aider / Goose /
/// Kiro / Kilocode / Amp / Auggie / Junie 等任意 OpenAI/Anthropic 兼容 CLI 复用本地网关。
fn customcli_plan(
    home: &Path,
    provider: &str,
    base_url: &str,
    api_key: &str,
    models: &[String],
) -> LocalPlan {
    let dir = home.join(".phi");
    let path = dir.join("custom-cli.json");
    let model = first_model(models);
    LocalPlan {
        settings: settings_summary(base_url, api_key, models),
        provider: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["env".into(), provider.into()],
                value: json!({
                    "OPENAI_BASE_URL": base_url,
                    "OPENAI_API_KEY": api_key,
                    "OPENAI_MODEL": model,
                    "ANTHROPIC_BASE_URL": base_url.trim_end_matches("/v1"),
                    "ANTHROPIC_API_KEY": api_key,
                    "models": models,
                }),
            }],
        }],
        activate: vec![FilePlan {
            path: path.clone(),
            format: Format::Json,
            ops: vec![Op::Set {
                path: vec!["active".into()],
                value: json!(provider),
            }],
        }],
        remove: vec![FilePlan {
            path,
            format: Format::Json,
            ops: vec![Op::Delete {
                path: vec!["env".into(), provider.into()],
            }],
        }],
    }
}

/// 接入前先记下激活键现在的值；退出路由时原样放回。
pub fn stash(plan: &LocalPlan) -> Result<Vec<SavedValue>, AppError> {
    let mut saved = Vec::new();
    for file in &plan.activate {
        for op in &file.ops {
            let path = match op {
                Op::Set { path, .. } => path,
                _ => continue,
            };
            let value = files::read_value(&file.path, file.format, path)?;
            saved.push(SavedValue {
                file: file.path.to_string_lossy().into_owned(),
                path: path.clone(),
                value,
            });
        }
    }
    Ok(saved)
}

pub fn apply(plan: &LocalPlan) -> Result<(), AppError> {
    for file in plan.provider.iter().chain(plan.activate.iter()) {
        files::apply(&file.path, file.format, &file.ops)?;
    }
    Ok(())
}

pub fn remove(plan: &LocalPlan) -> Result<(), AppError> {
    for file in &plan.remove {
        files::apply(&file.path, file.format, &file.ops)?;
    }
    Ok(())
}

pub fn restore_best_effort(saved: &[SavedValue]) -> (Vec<SavedValue>, Vec<String>) {
    let mut failed = Vec::new();
    let mut errors = Vec::new();
    for value in saved {
        let path = PathBuf::from(&value.file);
        let format = if path.extension().is_some_and(|ext| ext == "toml") {
            Format::Toml
        } else {
            Format::Json
        };
        let op = match &value.value {
            Some(current) => Op::Set {
                path: value.path.clone(),
                value: current.clone(),
            },
            None => Op::Delete {
                path: value.path.clone(),
            },
        };
        if let Err(err) = files::apply(&path, format, &[op]) {
            errors.push(format!("{}: {err}", value.file));
            failed.push(value.clone());
        }
    }
    (failed, errors)
}

pub fn restore(saved: &[SavedValue]) -> Result<(), AppError> {
    let (_failed, errors) = restore_best_effort(saved);
    if errors.is_empty() {
        Ok(())
    } else {
        Err(AppError::Message(errors.join("; ")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn models() -> Vec<String> {
        vec!["glm-5".into(), "kimi-k3".into()]
    }

    fn read(path: &Path) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    struct Home(TempDir);

    impl Home {
        fn new() -> Self {
            Self(TempDir::new().unwrap())
        }
        fn path(&self) -> &Path {
            self.0.path()
        }
    }

    fn connect(home: &Path, id: &str) -> LocalPlan {
        let plan = plan_in(
            home,
            id,
            "http://127.0.0.1:15721/ingress/v1",
            "phi-local-v1:test",
            &models(),
        )
        .unwrap();
        let saved = stash(&plan).unwrap();
        apply(&plan).unwrap();
        let _ = saved;
        plan
    }

    #[test]
    fn commandcode_writes_a_provider_row_and_points_the_model_at_it() {
        let home = Home::new();
        connect(home.path(), "commandcode");
        let providers = read(&home.path().join(".commandcode/providers.json"));
        let value: Value = json5::from_str(&providers).unwrap();
        let row = &value["provider"]["phi-route-commandcode"];
        assert_eq!(row["api"], "openai-completions");
        assert_eq!(row["baseURL"], "http://127.0.0.1:15721/ingress/v1");
        assert_eq!(row["models"]["glm-5"]["name"], "glm-5");
        let settings: Value =
            json5::from_str(&read(&home.path().join(".commandcode/settings.json"))).unwrap();
        assert_eq!(settings["modelProvider"], "phi-route-commandcode");
        assert_eq!(settings["model"], "phi-route-commandcode/glm-5");
    }

    #[test]
    fn crush_splits_the_provider_from_the_pick() {
        let home = Home::new();
        let plan = connect(home.path(), "crush");
        // 断言读计划自己给出的路径，而不是测试另算一份：
        // Windows 上 Crush 把配置和数据都放在 %LOCALAPPDATA%\crush\crush.json，
        // unix 上才分成 config_root / data_root 两个文件。
        let config: Value = json5::from_str(&read(&plan.provider[0].path)).unwrap();
        assert_eq!(
            config["providers"]["phi-route-crush"]["base_url"],
            "http://127.0.0.1:15721/ingress/v1"
        );
        let data: Value = json5::from_str(&read(&plan.activate[0].path)).unwrap();
        assert_eq!(data["models"]["large"]["provider"], "phi-route-crush");
        assert_eq!(data["models"]["large"]["model"], "glm-5");
    }

    #[test]
    fn droid_upserts_custom_models_without_moving_the_users() {
        let home = Home::new();
        let path = home.path().join(".factory/settings.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            r#"{"customModels":[{"id":"custom:mine/1","model":"mine","displayName":"Mine"}],"sessionDefaultSettings":{"model":"custom:mine/1"}}"#,
        )
        .unwrap();
        let saved = {
            let plan = plan_in(
                home.path(),
                "droid",
                "http://127.0.0.1:15721/droid/v1",
                "key",
                &models(),
            )
            .unwrap();
            let saved = stash(&plan).unwrap();
            apply(&plan).unwrap();
            saved
        };
        let value: Value = json5::from_str(&read(&path)).unwrap();
        let entries = value["customModels"].as_array().unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0]["id"], "custom:mine/1");
        assert_eq!(entries[1]["id"], "custom:phi-route-droid/glm-5");
        assert_eq!(
            value["sessionDefaultSettings"]["model"],
            "custom:phi-route-droid/glm-5"
        );

        let plan = plan_in(home.path(), "droid", "", "", &[]).unwrap();
        remove(&plan).unwrap();
        restore(&saved).unwrap();
        let value: Value = json5::from_str(&read(&path)).unwrap();
        assert_eq!(value["customModels"].as_array().unwrap().len(), 1);
        assert_eq!(value["sessionDefaultSettings"]["model"], "custom:mine/1");
    }

    #[test]
    fn kimi_adds_tables_and_restores_the_previous_default() {
        let home = Home::new();
        let path = home.path().join(".kimi-code/config.toml");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            "default_model = \"mine\"\n\n[providers.mine]\ntype = \"kimi\"\n",
        )
        .unwrap();
        let saved = {
            let plan = plan_in(
                home.path(),
                "kimi",
                "http://127.0.0.1:15721/kimi/v1",
                "key",
                &models(),
            )
            .unwrap();
            let saved = stash(&plan).unwrap();
            apply(&plan).unwrap();
            saved
        };
        let value: toml::Value = toml::from_str(&read(&path)).unwrap();
        assert_eq!(
            value["default_model"].as_str(),
            Some("phi-route-kimi/glm-5")
        );
        assert_eq!(
            value["providers"]["phi-route-kimi"]["api_key"].as_str(),
            Some("key")
        );
        assert_eq!(
            value["models"]["phi-route-kimi/glm-5"]["provider"].as_str(),
            Some("phi-route-kimi")
        );
        assert_eq!(value["providers"]["mine"]["type"].as_str(), Some("kimi"));

        let plan = plan_in(home.path(), "kimi", "", "", &[]).unwrap();
        remove(&plan).unwrap();
        restore(&saved).unwrap();
        let value: toml::Value = toml::from_str(&read(&path)).unwrap();
        assert_eq!(value["default_model"].as_str(), Some("mine"));
        assert!(value["providers"].get("phi-route-kimi").is_none());
        assert!(
            value.get("models").is_none() || value["models"].get("phi-route-kimi/glm-5").is_none()
        );
    }

    #[test]
    fn atomcode_adds_an_account_and_model_tables() {
        let home = Home::new();
        connect(home.path(), "atomcode");
        let value: toml::Value =
            toml::from_str(&read(&home.path().join(".atomcode/config.toml"))).unwrap();
        assert_eq!(
            value["default_provider"].as_str(),
            Some("phi-route-atomcode")
        );
        assert_eq!(
            value["default_model"].as_str(),
            Some("phi-route-atomcode/glm-5")
        );
        assert_eq!(
            value["provider_accounts"]["phi-route-atomcode"]["provider"].as_str(),
            Some("openai-compatible")
        );
        assert_eq!(
            value["models"]["phi-route-atomcode/kimi-k3"]["account"].as_str(),
            Some("phi-route-atomcode")
        );
    }

    #[test]
    fn omo_writes_pi_shaped_models_and_defaults() {
        let home = Home::new();
        connect(home.path(), "omo");
        let models_file: Value =
            json5::from_str(&read(&home.path().join(".omo/agent/models.json"))).unwrap();
        assert_eq!(
            models_file["providers"]["phi-route-omo"]["baseUrl"],
            "http://127.0.0.1:15721/ingress/v1"
        );
        assert_eq!(
            models_file["providers"]["phi-route-omo"]["models"][0]["id"],
            "glm-5"
        );
        let settings: Value =
            json5::from_str(&read(&home.path().join(".omo/agent/settings.json"))).unwrap();
        assert_eq!(settings["defaultProvider"], "phi-route-omo");
        assert_eq!(settings["defaultModel"], "glm-5");
    }

    #[test]
    fn disconnect_removes_the_provider_and_restores_activation() {
        let home = Home::new();
        let plan = plan_in(
            home.path(),
            "commandcode",
            "http://127.0.0.1:15721/commandcode/v1",
            "key",
            &models(),
        )
        .unwrap();
        let saved = stash(&plan).unwrap();
        apply(&plan).unwrap();
        // 模型被用户改过：退出时按接入前记录恢复。
        let plan = plan_in(home.path(), "commandcode", "", "", &[]).unwrap();
        remove(&plan).unwrap();
        restore(&saved).unwrap();
        let providers: Value =
            json5::from_str(&read(&home.path().join(".commandcode/providers.json"))).unwrap();
        assert!(providers["provider"].get("phi-route-commandcode").is_none());
        let settings: Value =
            json5::from_str(&read(&home.path().join(".commandcode/settings.json"))).unwrap();
        assert!(settings.get("model").is_none());
        assert!(settings.get("modelProvider").is_none());
    }

    #[test]
    fn cline_disconnect_preserves_existing_openai_api_key_and_removes_absent_one() {
        // Case 1: user already had an API key before attaching.
        let home = Home::new();
        let secrets_path = home.path().join(".cline/data/secrets.json");
        std::fs::create_dir_all(secrets_path.parent().unwrap()).unwrap();
        std::fs::write(&secrets_path, r#"{"openAiApiKey":"user-real-key"}"#).unwrap();

        let plan = plan_in(
            home.path(),
            "cline",
            "http://127.0.0.1:15721/cline/v1",
            "phi-proxy-key",
            &models(),
        )
        .unwrap();
        let saved = stash(&plan).unwrap();
        apply(&plan).unwrap();
        let during: Value = json5::from_str(&read(&secrets_path)).unwrap();
        assert_eq!(during["openAiApiKey"], "phi-proxy-key");

        let rm_plan = plan_in(home.path(), "cline", "", "", &[]).unwrap();
        remove(&rm_plan).unwrap();
        restore(&saved).unwrap();
        let after: Value = json5::from_str(&read(&secrets_path)).unwrap();
        assert_eq!(
            after["openAiApiKey"], "user-real-key",
            "existing user openAiApiKey must be restored on disconnect"
        );

        // Case 2: user had no key before attaching -> disconnect removes proxy key.
        let empty_home = Home::new();
        let empty_secrets = empty_home.path().join(".cline/data/secrets.json");
        let plan2 = plan_in(
            empty_home.path(),
            "cline",
            "http://127.0.0.1:15721/cline/v1",
            "phi-proxy-key",
            &models(),
        )
        .unwrap();
        let saved2 = stash(&plan2).unwrap();
        apply(&plan2).unwrap();
        let rm_plan2 = plan_in(empty_home.path(), "cline", "", "", &[]).unwrap();
        remove(&rm_plan2).unwrap();
        restore(&saved2).unwrap();
        let after2: Value = json5::from_str(&read(&empty_secrets)).unwrap();
        assert!(
            after2.get("openAiApiKey").is_none(),
            "absent openAiApiKey must be removed on disconnect"
        );
    }

    #[test]
    fn restore_continues_past_failed_file_and_reports_errors() {
        let home = Home::new();
        let data = home.path().join(".cline/data");
        std::fs::create_dir_all(&data).unwrap();
        let state_path = data.join("globalState.json");
        let secrets_path = data.join("secrets.json");
        std::fs::write(&state_path, r#"{"apiProvider":"openai"}"#).unwrap();
        std::fs::write(&secrets_path, r#"{"openAiApiKey":"user-real-key"}"#).unwrap();

        let plan = plan_in(
            home.path(),
            "cline",
            "http://127.0.0.1:15721/cline/v1",
            "phi-proxy-key",
            &models(),
        )
        .unwrap();
        let saved = stash(&plan).unwrap();
        apply(&plan).unwrap();
        let rm_plan = plan_in(home.path(), "cline", "", "", &[]).unwrap();
        remove(&rm_plan).unwrap();

        // Corrupt globalState.json so the first file fails to restore.
        std::fs::write(&state_path, "{not valid json").unwrap();
        let err = restore(&saved).expect_err("corrupt file must return error");
        assert!(!err.to_string().is_empty());

        // secrets.json must STILL have been restored despite globalState.json failing!
        let after_secrets: Value = json5::from_str(&read(&secrets_path)).unwrap();
        assert_eq!(
            after_secrets["openAiApiKey"], "user-real-key",
            "restore must continue restoring later files even when an earlier file fails"
        );

        // Verify restore_best_effort preserves failed entries for retry once file is repaired.
        let (remaining, errs) = restore_best_effort(&saved);
        assert!(!errs.is_empty());
        assert!(remaining
            .iter()
            .any(|v| v.file.ends_with("globalState.json")));
        assert!(!remaining.iter().any(|v| v.file.ends_with("secrets.json")));
        std::fs::write(&state_path, r#"{"apiProvider":"other"}"#).unwrap();
        let (remaining2, errs2) = restore_best_effort(&remaining);
        assert!(errs2.is_empty());
        assert!(remaining2.is_empty());
        let after_state: Value = json5::from_str(&read(&state_path)).unwrap();
        assert_eq!(after_state["apiProvider"], "openai");
    }
}
