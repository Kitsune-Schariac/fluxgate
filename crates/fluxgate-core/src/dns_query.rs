//! 最小 DNS 报文编解码：只做一条 A 查询、只取回第一条 A 记录。
//!
//! 给 Android 的连接归属反查用（`src-tauri/src/android/owners.rs`）。fake-ip 模式下应用连的是假 IP，
//! 内核 `/connections` 里的 `destinationIP` 要么为空（走代理、远端解析），要么是解析后的真实地址（直连），
//! 两种都拼不出 `getConnectionOwnerUid` 要的四元组。向内核自己的 DNS 监听问一次 host 的 A 记录，
//! 拿到的才是应用当时连的那个假 IP。
//!
//! 桌面不走这条路径，但纯函数放在核心里才能在桌面目标上跑单元测试（`android/` 下的代码编不了桌面目标）。
//! 不引第三方 DNS 库：这里只有两种报文，几十行就够，手机端也少一个依赖。

use std::net::Ipv4Addr;

/// 域名编码后的上限（RFC 1035：255 字节，含各段的长度字节和结尾的 0）
const MAX_NAME_BYTES: usize = 255;
/// 指针压缩的跳转次数上限：畸形报文里两个指针互相指向时会死循环
const MAX_POINTER_JUMPS: usize = 16;

/// 构造一条 A 记录的查询报文；域名不合法（空、某段超过 63 字节、总长超过 255）时返回 None。
///
/// 只带一个问题和 `RD`（递归）标志，其余计数全 0：内核的 `dns.listen` 只认这种最小查询。
pub fn build_a_query(id: u16, host: &str) -> Option<Vec<u8>> {
    // 内核给的 host 有的带结尾的点（完全限定名写法），两种都当同一个域名
    let host = host.trim().trim_end_matches('.');
    if host.is_empty() {
        return None;
    }
    let mut packet = Vec::with_capacity(64);
    packet.extend_from_slice(&id.to_be_bytes());
    // RD = 1，一个问题，没有答案 / 授权 / 附加记录
    packet.extend_from_slice(&[0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    let questions_at = packet.len();
    for label in host.split('.') {
        // 空标签（`a..b`）和超长标签都不是合法域名
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        packet.push(u8::try_from(label.len()).ok()?);
        packet.extend_from_slice(label.as_bytes());
    }
    // 结尾的 0 加 QTYPE(A) / QCLASS(IN)
    packet.extend_from_slice(&[0x00, 0x00, 0x01, 0x00, 0x01]);
    if packet.len() - questions_at > MAX_NAME_BYTES {
        return None;
    }
    Some(packet)
}

/// 从一条应答里取第一条 A 记录。
///
/// 以下情况一律返回 None，调用方按「查不到归属」处理：报文短于头部、ID 对不上（旧应答或串包）、
/// 不是应答、被截断（TC）、RCODE 非 0、没有 A 记录、结构畸形（越界、指针成环）。
pub fn parse_a_answer(id: u16, packet: &[u8]) -> Option<Ipv4Addr> {
    let header = packet.get(..12)?;
    if u16::from_be_bytes([header[0], header[1]]) != id {
        return None;
    }
    let flags = u16::from_be_bytes([header[2], header[3]]);
    // QR：只接受应答；TC：截断的应答后面可能缺记录；RCODE：NXDOMAIN / SERVFAIL 之类没有可用结果
    if flags & 0x8000 == 0 || flags & 0x0200 != 0 || flags & 0x000F != 0 {
        return None;
    }
    let questions = u16::from_be_bytes([header[4], header[5]]);
    let answers = u16::from_be_bytes([header[6], header[7]]);
    let mut pos = 12;
    // 问题段：域名 + QTYPE(2) + QCLASS(2)
    for _ in 0..questions {
        pos = skip_name(packet, pos)?;
        pos = pos.checked_add(4)?;
        if pos > packet.len() {
            return None;
        }
    }
    for _ in 0..answers {
        pos = skip_name(packet, pos)?;
        let head = packet.get(pos..pos.checked_add(10)?)?;
        let record_type = u16::from_be_bytes([head[0], head[1]]);
        let record_class = u16::from_be_bytes([head[2], head[3]]);
        let rdlen = usize::from(u16::from_be_bytes([head[8], head[9]]));
        pos = pos.checked_add(10)?;
        let rdata = packet.get(pos..pos.checked_add(rdlen)?)?;
        // CNAME 之类先跳过：假 IP 一定来自 A 记录
        if record_type == 1 && record_class == 1 && rdlen == 4 {
            return Some(Ipv4Addr::new(rdata[0], rdata[1], rdata[2], rdata[3]));
        }
        pos = pos.checked_add(rdlen)?;
    }
    None
}

/// 跳过一段域名（可能带压缩指针），返回后面那个字段的偏移。
///
/// 指针占两个字节，出现指针时名字在原位置的那部分就结束了；为了发现畸形数据，还会顺着
/// 目标把剩下的名字走一遍（每一步都校验越界），但返回的仍是第一处指针之后的偏移。
/// 指针必须指向前面（偏移严格递减），否则两段指针互相指向时永远不会结束。
fn skip_name(packet: &[u8], start: usize) -> Option<usize> {
    let mut pos = start;
    // 遇到过指针后，名字在原位置的结束偏移
    let mut after = None;
    let mut jumps = 0;
    loop {
        let len = *packet.get(pos)?;
        if len == 0 {
            return Some(after.unwrap_or(pos + 1));
        }
        if len & 0xC0 == 0xC0 {
            let second = *packet.get(pos + 1)?;
            let target = (usize::from(len & 0x3F) << 8) | usize::from(second);
            if target >= pos {
                return None;
            }
            jumps += 1;
            if jumps > MAX_POINTER_JUMPS {
                return None;
            }
            after.get_or_insert(pos + 2);
            pos = target;
            continue;
        }
        // 最高两位是 01 / 10 的保留编码
        if len & 0xC0 != 0 {
            return None;
        }
        pos = pos.checked_add(1 + usize::from(len))?;
        if pos > packet.len() {
            return None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一条正常的应答：问题段照抄查询，答案里有一条 A 记录。
    fn answer(id: u16, record: &[u8]) -> Vec<u8> {
        let mut packet = build_a_query(id, "example.com").expect("query");
        packet[2] = 0x81; // QR = 1 + RD
        packet[3] = 0x80; // RA
        packet[7] = 1; // ANCOUNT = 1
        packet.extend_from_slice(record);
        packet
    }

    #[test]
    fn builds_a_minimal_a_query() {
        let packet = build_a_query(0x1234, "example.com").expect("query");
        assert_eq!(
            packet,
            [
                0x12, 0x34, // ID
                0x01, 0x00, // RD，标准查询
                0x00, 0x01, // QDCOUNT
                0x00, 0x00, // ANCOUNT
                0x00, 0x00, // NSCOUNT
                0x00, 0x00, // ARCOUNT
                7, b'e', b'x', b'a', b'm', b'p', b'l', b'e', 3, b'c', b'o', b'm', 0, 0x00, 0x01,
                0x00, 0x01,
            ]
        );
        // 结尾的点是同一个域名
        assert_eq!(
            build_a_query(1, "example.com."),
            build_a_query(1, "example.com")
        );
        assert!(build_a_query(1, "a..b").is_none(), "空标签");
        assert!(
            build_a_query(1, &"a".repeat(64)).is_none(),
            "标签超过 63 字节"
        );
        assert!(build_a_query(1, "").is_none());
        assert!(build_a_query(1, ".").is_none());
        assert!(build_a_query(1, &format!("{}.com", "a".repeat(64) + "b")).is_none());
    }

    #[test]
    fn parses_the_first_a_record() {
        // 名字用压缩指针指回问题段的 example.com（偏移 12），这是内核实际会给的写法
        let record = [
            0xC0, 0x0C, // NAME → 12
            0x00, 0x01, // TYPE A
            0x00, 0x01, // CLASS IN
            0x00, 0x00, 0x00, 0x3C, // TTL
            0x00, 0x04, // RDLENGTH
            198, 18, 0, 7,
        ];
        let packet = answer(0x1234, &record);
        assert_eq!(
            parse_a_answer(0x1234, &packet),
            Some(Ipv4Addr::new(198, 18, 0, 7))
        );
    }

    #[test]
    fn skips_non_a_records_before_the_answer() {
        // 先来一条 CNAME（RDLENGTH 9 是编码过的名字），后面才是 A
        let cname = [
            0xC0, 0x0C, 0x00, 0x05, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3C, 0x00, 0x02, 0xC0, 0x0C,
        ];
        let a = [
            0xC0, 0x0C, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3C, 0x00, 0x04, 198, 18, 0, 9,
        ];
        let mut packet = answer(0x1234, &cname);
        packet[7] = 2; // ANCOUNT = 2
        packet.extend_from_slice(&a);
        assert_eq!(
            parse_a_answer(0x1234, &packet),
            Some(Ipv4Addr::new(198, 18, 0, 9))
        );
    }

    #[test]
    fn rejects_answers_without_an_a_record() {
        // AAAA 记录不算答案
        let record = [
            0xC0, 0x0C, 0x00, 0x1C, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3C, 0x00, 0x10, 0x20, 0x01,
            0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
        ];
        assert_eq!(parse_a_answer(0x1234, &answer(0x1234, &record)), None);
        // ANCOUNT 为 0
        let mut empty = build_a_query(7, "example.com").expect("query");
        empty[2] = 0x81;
        assert_eq!(parse_a_answer(7, &empty), None);
    }

    #[test]
    fn rejects_truncated_and_malformed_packets() {
        let record = [
            0xC0, 0x0C, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3C, 0x00, 0x04, 198, 18, 0, 7,
        ];
        let packet = answer(0x1234, &record);
        // 头部都不完整
        assert_eq!(parse_a_answer(0x1234, &packet[..8]), None);
        // A 记录的地址被切断
        assert_eq!(parse_a_answer(0x1234, &packet[..packet.len() - 1]), None);
        // 问题段被切断
        assert_eq!(parse_a_answer(0x1234, &packet[..14]), None);
        // 保留的长度编码（最高两位 01）
        let mut bad_label = packet.clone();
        bad_label[12] = 0x47;
        assert_eq!(parse_a_answer(0x1234, &bad_label), None);
        // 指针指向自己：不判环会死循环
        let mut looping = packet.clone();
        looping[12] = 0xC0;
        looping[13] = 0x0C;
        assert_eq!(parse_a_answer(0x1234, &looping), None);
        // 指针越界
        let mut out_of_range = packet.clone();
        out_of_range[12] = 0xC0;
        out_of_range[13] = 0xFF;
        assert_eq!(parse_a_answer(0x1234, &out_of_range), None);
    }

    #[test]
    fn rejects_mismatched_ids_and_failed_responses() {
        let record = [
            0xC0, 0x0C, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3C, 0x00, 0x04, 198, 18, 0, 7,
        ];
        let packet = answer(0x1234, &record);
        // ID 不匹配：多半是上一条查询的超时应答
        assert_eq!(parse_a_answer(0x1235, &packet), None);
        // NXDOMAIN
        let mut nxdomain = packet.clone();
        nxdomain[3] |= 0x03;
        assert_eq!(parse_a_answer(0x1234, &nxdomain), None);
        // 截断标志
        let mut truncated = packet.clone();
        truncated[2] |= 0x02;
        assert_eq!(parse_a_answer(0x1234, &truncated), None);
        // 不是应答（照抄查询再补答案）
        let mut query = packet.clone();
        query[2] &= 0x7F;
        assert_eq!(parse_a_answer(0x1234, &query), None);
    }
}
