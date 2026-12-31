//! 找出组网里有快速通道的设备，测通了才用。配置怎么注入见 `compiler/mesh.rs`。
//!
//! 有快速通道的设备在组网里报约定的主机名，反查虚拟 IP 就能认出来。快速通道的节点要写在配置里，
//! 所以第一次见到的设备要重载一次；记住之后，以后启动直接带着它们。

use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use tokio::time::Instant;

use super::{MeshSettings, MeshStatus, Subnet};
use crate::compiler::{Device, FAST_HOSTNAME, FAST_PORT, MeshPlan, NODE_NAME};
use crate::core::api::{self, Endpoint};
use crate::error::AppResult;
use crate::{Core, db};

const DEVICES_KEY: &str = "mesh.devices";
/// 连上之后隔多久找一次。开头密一些：路由信息要一会儿才到，刚换网络时也容易测不通
const SCAN_SECS: &[u64] = &[2, 10, 30, 120, 300];
/// 反查只在本机内核里进行，不产生网络流量
const LOOKUPS: usize = 16;
const PROBE_TIMEOUT_MS: u32 = 5000;
const MAX_DEVICES: usize = 32;

/// 见过的设备。换了网络就作废。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Known {
    network: String,
    /// 本机所在的 /24。反查只看这一段，之外的设备走普通通道
    subnet: String,
    /// 最近在线的排前面
    ips: Vec<Ipv4Addr>,
}

impl Known {
    fn matches(&self, settings: &MeshSettings) -> bool {
        self.network == settings.network_name
            && nearby(settings).is_some_and(|net| net.to_string() == self.subnet)
    }
}

fn nearby(settings: &MeshSettings) -> Option<Subnet> {
    let own = Subnet::parse_any(&settings.virtual_ip)?;
    Some(Subnet { prefix: 24, ..own })
}

/// 这份设置下见过的设备，按地址排序，生成的配置才稳定。
pub(crate) fn known(ctx: &Core, settings: &MeshSettings) -> Vec<Ipv4Addr> {
    let mut ips = load(ctx, settings).ips;
    ips.sort_unstable();
    ips
}

fn load(ctx: &Core, settings: &MeshSettings) -> Known {
    ctx.with_db(|conn| db::get_setting::<Known>(conn, DEVICES_KEY))
        .unwrap_or_else(|e| {
            tracing::warn!(error = %e, "读取组网设备失败");
            None
        })
        .filter(|known| known.matches(settings))
        .unwrap_or_default()
}

/// 在线的排前面，超出上限丢掉最久没见的。已经认识的排在新来的前面：
/// 在线的比上限还多时名单也不会来回变，否则每次都要重载。
fn merge(old: &[Ipv4Addr], online: &[Ipv4Addr]) -> Vec<Ipv4Addr> {
    let (seen, gone): (Vec<_>, Vec<_>) = old.iter().partition(|ip| online.contains(ip));
    let new = online.iter().filter(|ip| !old.contains(ip)).copied();
    let mut ips = seen;
    ips.extend(new);
    ips.extend(gone);
    ips.truncate(MAX_DEVICES);
    ips
}

/// 一次会话里一直跑着，会话结束时由调用方停掉。
pub(super) async fn watch(ctx: Arc<Core>, ep: Endpoint, settings: MeshSettings, plan: MeshPlan) {
    let client = match api::controller_client() {
        Ok(client) => client,
        Err(e) => {
            tracing::warn!(error = %e, "不能查找组网设备");
            return;
        }
    };
    let mesh = Arc::clone(ctx.mesh());
    let mut status_rx = mesh.status.subscribe();
    let mut nudge_rx = mesh.nudge.subscribe();
    let mut step = 0;
    let mut since = Instant::now();
    loop {
        let connected = *status_rx.borrow() == MeshStatus::Connected;
        if status_rx
            .wait_for(|status| *status == MeshStatus::Connected)
            .await
            .is_err()
        {
            return;
        }
        if !connected {
            step = 0;
            since = Instant::now();
        }
        let wait = Duration::from_secs(SCAN_SECS[step.min(SCAN_SECS.len() - 1)]);
        // 熄屏而且不需要被访问时不定时检查，省电；亮屏会触发 nudge
        let active = *mesh.screen.borrow() || settings.allow_access;
        tokio::select! {
            () = tokio::time::sleep_until(since + wait), if active => step += 1,
            changed = nudge_rx.changed() => {
                if changed.is_err() {
                    return;
                }
                step = 0;
                since = Instant::now();
                continue;
            }
            changed = status_rx.changed() => {
                if changed.is_err() {
                    return;
                }
                continue;
            }
        }
        since = Instant::now();

        let online = if plan.discover {
            let online = scan(&client, &ep, &settings).await;
            if let Err(e) = remember(&ctx, &settings, &online) {
                tracing::warn!(error = %e, "保存组网设备失败");
            }
            let missing = known(&ctx, &settings)
                .iter()
                .any(|ip| online.contains(ip) && plan.devices.iter().all(|d| d.ip != *ip));
            // 重载会断开正在用的组网连接。已经记住了，等空下来或者下次重载时再带上
            if missing && !in_use(&client, &ep).await {
                tracing::info!("发现新的组网设备，重新下发配置");
                ctx.compiler().schedule();
            }
            Some(online)
        } else {
            None
        };
        let checks = plan.devices.iter().map(|device| {
            let online = online.as_ref().is_none_or(|ips| ips.contains(&device.ip));
            choose(&client, &ep, &plan.node, device, online)
        });
        futures_util::future::join_all(checks).await;
    }
}

async fn scan(client: &reqwest::Client, ep: &Endpoint, settings: &MeshSettings) -> Vec<Ipv4Addr> {
    let Some(net) = nearby(settings) else {
        return Vec::new();
    };
    let base = u32::from(net.network());
    stream::iter((1..255).map(|n| Ipv4Addr::from(base | n)))
        .filter(|ip| std::future::ready(*ip != net.addr))
        .map(|ip| async move {
            let name = api::reverse_lookup(client, ep, ip).await.ok().flatten();
            // 内核会在主机名后面补上组网的域
            let fast = name.is_some_and(|name| name.split('.').next() == Some(FAST_HOSTNAME));
            fast.then_some(ip)
        })
        .buffer_unordered(LOOKUPS)
        .filter_map(std::future::ready)
        .collect()
        .await
}

fn remember(ctx: &Core, settings: &MeshSettings, online: &[Ipv4Addr]) -> AppResult<()> {
    let old = load(ctx, settings);
    let ips = merge(&old.ips, online);
    let (Some(net), true) = (nearby(settings), ips != old.ips) else {
        return Ok(());
    };
    let known = Known {
        network: settings.network_name.clone(),
        subnet: net.to_string(),
        ips,
    };
    ctx.with_db(|conn| db::set_setting(conn, DEVICES_KEY, &known))
}

/// 有没有程序正在用组网，包括别的设备连进来的。读不到时当成有。
async fn in_use(client: &reqwest::Client, ep: &Endpoint) -> bool {
    match api::connections(client, ep).await {
        // 快速通道的节点和设备组也以组网节点的名字开头；Inner 是它自己的传输
        Ok(items) => items
            .iter()
            .any(|c| !c.is_inner() && c.chains.iter().any(|name| name.starts_with(NODE_NAME))),
        Err(e) => {
            tracing::debug!(error = %e, "读取连接失败，先不重载");
            true
        }
    }
}

/// 测通选快速通道，否则选普通通道。只影响之后的新连接。
async fn choose(
    client: &reqwest::Client,
    ep: &Endpoint,
    node: &str,
    device: &Device,
    online: bool,
) {
    let mut fast = false;
    if online {
        let url = format!("http://{}:{FAST_PORT}/", device.ip);
        match api::proxy_delay(client, ep, &device.fast, &url, PROBE_TIMEOUT_MS).await {
            Ok(delay) => fast = delay.is_some(),
            // 内核正在重启或重载，下次再说
            Err(_) => return,
        }
    }
    let want = if fast { device.fast.as_str() } else { node };
    match api::proxy_now(client, ep, &device.group).await {
        Ok(now) if now.as_deref() == Some(want) => return,
        Ok(_) => {}
        Err(_) => return,
    }
    match api::select_proxy(ep, &device.group, want).await {
        Ok(()) => tracing::info!(device = %device.ip, fast, "切换组网通道"),
        Err(e) => tracing::warn!(device = %device.ip, error = %e, "切换组网通道失败"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ips(last: impl IntoIterator<Item = u8>) -> Vec<Ipv4Addr> {
        let ip = |n| Ipv4Addr::new(10, 144, 77, n);
        last.into_iter().map(ip).collect()
    }

    fn settings() -> MeshSettings {
        MeshSettings {
            network_name: "home".into(),
            virtual_ip: "10.144.77.3/16".into(),
            ..MeshSettings::default()
        }
    }

    #[test]
    fn online_devices_come_first_and_offline_ones_are_kept() {
        assert_eq!(merge(&ips([1, 2]), &ips([4, 2])), ips([2, 4, 1]));
        assert_eq!(merge(&ips([1, 2]), &[]), ips([1, 2]));
    }

    #[test]
    fn list_stays_the_same_when_more_devices_are_online_than_fit() {
        let online = ips(1..=60);
        let first = merge(&[], &online);
        assert_eq!(first.len(), MAX_DEVICES);
        let mut shuffled = online.clone();
        shuffled.reverse();
        assert_eq!(merge(&first, &shuffled), first);
        // 满了以后，新上线的顶掉最久没见的
        let next = merge(&first, &ips([99]));
        assert_eq!((next.len(), next[0]), (MAX_DEVICES, ips([99])[0]));
    }

    #[test]
    fn known_devices_belong_to_one_network() {
        let known = Known {
            network: "home".into(),
            subnet: "10.144.77.0/24".into(),
            ips: ips([9]),
        };
        assert!(known.matches(&settings()));
        let mut other = settings();
        other.network_name = "work".into();
        assert!(!known.matches(&other));
        other = settings();
        other.virtual_ip = "10.144.78.3/16".into();
        assert!(!known.matches(&other));
    }
}
