//! 更新清单：验签、解析、挑出本平台可用的新版本，以及安装包的哈希校验（纯函数）。

use std::collections::HashMap;
use std::io::Read;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Asset {
    pub url: String,
    pub size: u64,
    /// 小写十六进制
    pub sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: String,
    published_at: String,
    notes: String,
    assets: HashMap<String, Asset>,
}

/// 本平台能装的一个新版本。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub version: String,
    pub published_at: String,
    /// 纯文本，按行显示
    pub notes: String,
    pub asset: Asset,
}

/// 签名和公钥都是 `tauri signer` 的输出：minisign 文本再套一层 Base64。
///
/// 必须先验签再解析：清单来自网络，没有验过的内容一个字段都不该用。
pub fn verify(body: &[u8], signature: &str, public_key: &str) -> Result<(), String> {
    let decode = |text: &str| {
        STANDARD
            .decode(text.trim())
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
    };
    let public_key = decode(public_key)
        .and_then(|text| PublicKey::decode(&text).ok())
        .ok_or("内置的更新公钥无效")?;
    let signature = decode(signature)
        .and_then(|text| Signature::decode(&text).ok())
        .ok_or("更新清单的签名格式不正确")?;
    public_key
        .verify(body, &signature, false)
        .map_err(|_| "更新清单的签名不对，内容可能被改过，已拒绝使用".to_owned())
}

/// 返回比 `current` 新的版本。没有本平台的安装包时按「没有更新」处理：允许某一版只发一端。
pub fn newer_release(
    body: &[u8],
    current: &str,
    platform: &str,
) -> Result<Option<Release>, String> {
    let mut manifest: Manifest =
        serde_json::from_slice(body).map_err(|e| format!("更新清单无法解析：{e}"))?;
    let version =
        Version::parse(&manifest.version).map_err(|_| "更新清单里的版本号无效".to_owned())?;
    let current = Version::parse(current).map_err(|_| "当前版本号无效".to_owned())?;
    if version <= current {
        return Ok(None);
    }
    Ok(manifest.assets.remove(platform).map(|asset| Release {
        version: version.to_string(),
        published_at: manifest.published_at,
        notes: manifest.notes,
        asset,
    }))
}

/// 内容的大小和哈希是否与清单一致。Windows 安装前会对锁住的文件句柄再查一次，所以收 `Read` 而不是路径。
pub fn matches(asset: &Asset, mut content: impl Read) -> std::io::Result<bool> {
    let mut hasher = Sha256::new();
    let size = std::io::copy(&mut content, &mut hasher)?;
    Ok(size == asset.size && hex(&hasher.finalize()) == asset.sha256)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // 一次性测试密钥签的样例，私钥没有保留。清单版本 9.1.0，只有 windows-x86_64
    const BODY: &[u8] = include_bytes!("fixtures/latest.json");
    const SIGNATURE: &str = include_str!("fixtures/latest.json.sig");
    const PUBLIC_KEY: &str = include_str!("fixtures/test.key.pub");

    #[test]
    fn accepts_manifest_signed_by_matching_key() {
        assert_eq!(verify(BODY, SIGNATURE, PUBLIC_KEY), Ok(()));
    }

    #[test]
    fn rejects_manifest_with_one_byte_changed() {
        let mut body = BODY.to_vec();
        let last = body.len() - 1;
        body[last] ^= 1;
        assert!(verify(&body, SIGNATURE, PUBLIC_KEY).is_err());
    }

    #[test]
    fn rejects_missing_signature_and_foreign_key() {
        assert!(verify(BODY, "", PUBLIC_KEY).is_err());
        // 正式公钥不认测试密钥签的清单；同时保证写进代码的公钥能解码
        let err = verify(BODY, SIGNATURE, super::super::PUBLIC_KEY).expect_err("foreign key");
        assert!(err.contains("签名不对"), "{err}");
    }

    #[test]
    fn only_newer_versions_count_as_updates() {
        let newer = |current| newer_release(BODY, current, "windows-x86_64").expect("manifest");
        assert_eq!(newer("9.0.9").map(|r| r.version).as_deref(), Some("9.1.0"));
        // 按数字比较而不是按字符串：10.0.0 比 9.1.0 新
        for current in ["9.1.0", "9.1.1", "10.0.0"] {
            assert_eq!(newer(current), None, "{current}");
        }
    }

    #[test]
    fn missing_platform_is_not_an_update() {
        assert_eq!(newer_release(BODY, "0.1.0", "android-aarch64"), Ok(None));
    }

    #[test]
    fn package_must_match_size_and_hash() {
        let asset = newer_release(BODY, "0.1.0", "windows-x86_64")
            .expect("manifest")
            .expect("release")
            .asset;
        assert!(matches(&asset, &b"hello world"[..]).expect("read"));
        assert!(!matches(&asset, &b"hello w0rld"[..]).expect("read"));
        assert!(!matches(&asset, &b"hello"[..]).expect("read"));
    }
}
