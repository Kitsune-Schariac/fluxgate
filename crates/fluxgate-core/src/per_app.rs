//! 分应用代理设置（`android.per_app`，父任务 design §5）。
//!
//! 桌面不用这个键，但类型、读写和校验放在核心里：Android 调试页和正式界面共用同一份规则，
//! 前端只拿到已经规整过的值。配置导出导入故意不碰它（设备本地设置，§7）。

use serde::{Deserialize, Serialize};

use crate::Core;
use crate::db;
use crate::error::{AppError, AppResult};

pub const PER_APP_KEY: &str = "android.per_app";

/// 自身包名，与 `tauri.android.conf.json` 的 identifier 一致。
/// 哪个模式都要把它挡在 VPN 外，否则内核出站会回环进 TUN（V6、V13）。
pub const SELF_PACKAGE: &str = "com.fluxgate.app";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PerAppMode {
    /// 全部应用走 VPN，只排除自己
    #[default]
    Off,
    /// 只有白名单里的应用走 VPN
    Allow,
    /// 黑名单里的应用不走 VPN
    Deny,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct PerAppConfig {
    pub mode: PerAppMode,
    pub allow: Vec<String>,
    pub deny: Vec<String>,
}

impl PerAppConfig {
    /// 保存前的规整与校验。白名单模式下一个应用都没有时必须拒绝：
    /// `Builder` 上一个名单方法都不调等于「全部应用 + 自己」都进 VPN，内核出站会回环（V13）。
    pub fn normalized(&self) -> AppResult<Self> {
        let allow = clean(&self.allow);
        let deny = clean(&self.deny);
        if self.mode == PerAppMode::Allow && allow.is_empty() {
            return Err(AppError::Core(
                "白名单模式至少要选一个应用，否则所有流量都不走代理".into(),
            ));
        }
        Ok(Self {
            mode: self.mode,
            allow,
            deny,
        })
    }
}

/// 去掉空白、空串、自己和重复项。用户可能直接粘一段包名列表进来。
fn clean(packages: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for package in packages {
        let package = package.trim();
        if package.is_empty() || package == SELF_PACKAGE || out.iter().any(|p| p == package) {
            continue;
        }
        out.push(package.to_owned());
    }
    out
}

/// 读设置。从没保存过时返回默认（全部走 VPN），损坏的值由 `db::get_setting` 当成没存过。
pub fn load(ctx: &Core) -> AppResult<PerAppConfig> {
    let stored = ctx.with_db(|conn| db::get_setting::<PerAppConfig>(conn, PER_APP_KEY))?;
    Ok(stored.unwrap_or_default())
}

pub fn save(ctx: &Core, config: &PerAppConfig) -> AppResult<()> {
    ctx.with_db(|conn| db::set_setting(conn, PER_APP_KEY, config))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalized_drops_self_blank_and_duplicates() {
        let config = PerAppConfig {
            mode: PerAppMode::Deny,
            allow: vec!["  ".into(), SELF_PACKAGE.into()],
            deny: vec![
                SELF_PACKAGE.into(),
                " com.android.chrome ".into(),
                "com.android.chrome".into(),
                String::new(),
            ],
        };
        let out = config.normalized().expect("deny 不要求名单非空");
        assert!(out.allow.is_empty());
        assert_eq!(out.deny, ["com.android.chrome"]);
    }

    #[test]
    fn allow_mode_rejects_an_empty_list() {
        let config = PerAppConfig {
            mode: PerAppMode::Allow,
            allow: vec![SELF_PACKAGE.into()],
            deny: Vec::new(),
        };
        let err = config.normalized().expect_err("白名单为空必须拒绝");
        assert!(err.to_string().contains("白名单"), "{err}");
    }

    #[test]
    fn off_mode_keeps_both_lists_for_the_next_switch() {
        // 三种模式共用一份存储：切模式时两份名单都要留着，否则来回切换会丢用户的勾选
        let config = PerAppConfig {
            mode: PerAppMode::Off,
            allow: vec!["com.android.chrome".into()],
            deny: vec!["com.tencent.mm".into()],
        };
        assert_eq!(config.normalized().expect("off"), config);
    }

    #[test]
    fn serialized_shape_matches_the_design() {
        let json = serde_json::to_string(&PerAppConfig {
            mode: PerAppMode::Allow,
            allow: vec!["com.android.chrome".into()],
            deny: Vec::new(),
        })
        .expect("序列化");
        assert_eq!(
            json,
            r#"{"mode":"allow","allow":["com.android.chrome"],"deny":[]}"#
        );
        // 旧版本存下来缺字段的值也要读得出来
        let old: PerAppConfig = serde_json::from_str(r#"{"mode":"deny"}"#).expect("反序列化");
        assert_eq!(old.mode, PerAppMode::Deny);
        assert!(old.allow.is_empty() && old.deny.is_empty());
    }
}
