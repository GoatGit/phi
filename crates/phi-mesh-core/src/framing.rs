use crate::protocol::MAX_FRAME_LEN;
use serde::{de::DeserializeOwned, Serialize};

/// 写入一条 4 字节大端长度前缀 JSON 帧。
pub async fn write_frame<T: Serialize>(
    send: &mut iroh::endpoint::SendStream,
    value: &T,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|e| format!("序列化失败：{e}"))?;
    if bytes.len() > MAX_FRAME_LEN {
        return Err("帧超过大小限制".into());
    }
    let len = (bytes.len() as u32).to_be_bytes();
    send.write_all(&len)
        .await
        .map_err(|e| format!("写入长度头失败：{e}"))?;
    send.write_all(&bytes)
        .await
        .map_err(|e| format!("写入消息体失败：{e}"))?;
    Ok(())
}

/// 读取一条 4 字节大端长度前缀 JSON 帧。
pub async fn read_frame<T: DeserializeOwned>(
    recv: &mut iroh::endpoint::RecvStream,
) -> Result<T, String> {
    let mut len_buf = [0u8; 4];
    recv.read_exact(&mut len_buf)
        .await
        .map_err(|e| format!("读取长度头失败：{e}"))?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_LEN {
        return Err("帧长度无效".into());
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf)
        .await
        .map_err(|e| format!("读取消息体失败：{e}"))?;
    serde_json::from_slice(&buf).map_err(|e| format!("解析帧失败：{e}"))
}
