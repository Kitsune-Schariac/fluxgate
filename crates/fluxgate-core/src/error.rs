use serde::{Serialize, Serializer};

/// App 后端统一错误类型。消息直接面向用户（界面只做中文），所以用中文写。
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("数据库错误：{0}")]
    Db(#[from] rusqlite::Error),

    #[error("文件读写失败：{0}")]
    Io(#[from] std::io::Error),

    #[error("数据库版本 v{found} 高于本程序支持的 v{supported}，请升级 FluxGate 后再打开")]
    SchemaTooNew { found: u32, supported: u32 },

    /// 内核 / 服务相关的失败，消息已经是面向用户的完整句子
    #[error("{0}")]
    Core(String),

    /// 订阅拉取、解析、校验的失败，消息已经是面向用户的完整句子
    #[error("{0}")]
    Subscription(String),

    /// 编排模型的校验与引用检查失败，消息已经是面向用户的完整句子
    #[error("{0}")]
    Compiler(String),

    /// 配置文件的导出导入失败，消息已经是面向用户的完整句子
    #[error("{0}")]
    Transfer(String),

    /// 检查、下载、安装更新的失败，消息已经是面向用户的完整句子
    #[error("{0}")]
    Update(String),

    #[error("内部错误：{0}")]
    Internal(String),
}

pub type AppResult<T> = Result<T, AppError>;

// 命令返回 Err 时 Tauri 会把它序列化给前端；前端只需要可展示的文本，
// 所以序列化成 Display 字符串，而不是把内部结构（含 rusqlite 细节）暴露出去
impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_as_user_facing_message() {
        let err = AppError::Transfer("这个文件来自更新版本的 FluxGate".into());
        assert_eq!(
            serde_json::to_string(&err).expect("serialize"),
            "\"这个文件来自更新版本的 FluxGate\""
        );
    }

    #[test]
    fn schema_too_new_is_serialized_as_well() {
        let err = AppError::SchemaTooNew {
            found: 9,
            supported: 1,
        };
        let json = serde_json::to_string(&err).expect("serialize");
        assert_eq!(
            json,
            "\"数据库版本 v9 高于本程序支持的 v1，请升级 FluxGate 后再打开\""
        );
    }
}
