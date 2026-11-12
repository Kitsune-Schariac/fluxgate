//! 从节点名识别地区（本任务 design.md §6），输出 ISO 3166-1 alpha-2。
//!
//! 按优先级逐级尝试，前一级命中就返回：国旗 emoji → 中文国名 / 城市 → 英文国名 / 城市 → 大写 ISO 代码。
//! 同一级里多个命中取位置最靠前的（「香港-日本 中转」→ HK），同一位置取最长的关键词（「印度尼西亚」不会被「印度」截胡）。

/// 中文关键词。只收国名和境外城市：国内入口城市（上海、广州……）出现在「沪日专线」这类中转节点里，收进来会误判。
/// 「中国」也不收，它常作「中国香港」「中国台湾」的前缀。
const ZH: &[(&str, &str)] = &[
    ("香港", "HK"),
    ("台湾", "TW"),
    ("台灣", "TW"),
    ("台北", "TW"),
    ("新北", "TW"),
    ("日本", "JP"),
    ("东京", "JP"),
    ("東京", "JP"),
    ("大阪", "JP"),
    ("埼玉", "JP"),
    ("新加坡", "SG"),
    ("狮城", "SG"),
    ("美国", "US"),
    ("美國", "US"),
    ("洛杉矶", "US"),
    ("圣何塞", "US"),
    ("西雅图", "US"),
    ("硅谷", "US"),
    ("纽约", "US"),
    ("芝加哥", "US"),
    ("达拉斯", "US"),
    ("凤凰城", "US"),
    ("波特兰", "US"),
    ("韩国", "KR"),
    ("韓國", "KR"),
    ("首尔", "KR"),
    ("春川", "KR"),
    ("英国", "GB"),
    ("伦敦", "GB"),
    ("德国", "DE"),
    ("法兰克福", "DE"),
    ("法国", "FR"),
    ("巴黎", "FR"),
    ("荷兰", "NL"),
    ("阿姆斯特丹", "NL"),
    ("加拿大", "CA"),
    ("多伦多", "CA"),
    ("澳大利亚", "AU"),
    ("澳洲", "AU"),
    ("悉尼", "AU"),
    ("俄罗斯", "RU"),
    ("莫斯科", "RU"),
    ("印度尼西亚", "ID"),
    ("印尼", "ID"),
    ("雅加达", "ID"),
    ("印度", "IN"),
    ("孟买", "IN"),
    ("土耳其", "TR"),
    ("伊斯坦布尔", "TR"),
    ("马来西亚", "MY"),
    ("吉隆坡", "MY"),
    ("泰国", "TH"),
    ("曼谷", "TH"),
    ("越南", "VN"),
    ("菲律宾", "PH"),
    ("马尼拉", "PH"),
    ("澳门", "MO"),
    ("澳門", "MO"),
    ("巴西", "BR"),
    ("阿根廷", "AR"),
    ("智利", "CL"),
    ("墨西哥", "MX"),
    ("阿联酋", "AE"),
    ("迪拜", "AE"),
    ("以色列", "IL"),
    ("意大利", "IT"),
    ("米兰", "IT"),
    ("西班牙", "ES"),
    ("瑞士", "CH"),
    ("瑞典", "SE"),
    ("芬兰", "FI"),
    ("挪威", "NO"),
    ("丹麦", "DK"),
    ("波兰", "PL"),
    ("爱尔兰", "IE"),
    ("乌克兰", "UA"),
    ("哈萨克斯坦", "KZ"),
    ("新西兰", "NZ"),
    ("南非", "ZA"),
    ("尼日利亚", "NG"),
    ("埃及", "EG"),
    ("沙特", "SA"),
    ("巴基斯坦", "PK"),
    ("孟加拉", "BD"),
    ("柬埔寨", "KH"),
    ("蒙古", "MN"),
    ("奥地利", "AT"),
    ("比利时", "BE"),
    ("葡萄牙", "PT"),
    ("捷克", "CZ"),
    ("匈牙利", "HU"),
    ("罗马尼亚", "RO"),
    ("希腊", "GR"),
    ("冰岛", "IS"),
    ("秘鲁", "PE"),
    ("哥伦比亚", "CO"),
    ("回国", "CN"),
];

/// 英文关键词，小写；按单词边界匹配（前后不能紧挨 ASCII 字母，数字可以：Tokyo01）。
const EN: &[(&str, &str)] = &[
    ("hong kong", "HK"),
    ("hongkong", "HK"),
    ("taiwan", "TW"),
    ("taipei", "TW"),
    ("japan", "JP"),
    ("tokyo", "JP"),
    ("osaka", "JP"),
    ("singapore", "SG"),
    ("united states", "US"),
    ("america", "US"),
    ("los angeles", "US"),
    ("san jose", "US"),
    ("seattle", "US"),
    ("silicon valley", "US"),
    ("new york", "US"),
    ("chicago", "US"),
    ("dallas", "US"),
    ("korea", "KR"),
    ("seoul", "KR"),
    ("united kingdom", "GB"),
    ("britain", "GB"),
    ("london", "GB"),
    ("germany", "DE"),
    ("frankfurt", "DE"),
    ("france", "FR"),
    ("paris", "FR"),
    ("netherlands", "NL"),
    ("amsterdam", "NL"),
    ("canada", "CA"),
    ("toronto", "CA"),
    ("australia", "AU"),
    ("sydney", "AU"),
    ("russia", "RU"),
    ("moscow", "RU"),
    ("india", "IN"),
    ("mumbai", "IN"),
    ("turkey", "TR"),
    ("istanbul", "TR"),
    ("malaysia", "MY"),
    ("kuala lumpur", "MY"),
    ("thailand", "TH"),
    ("bangkok", "TH"),
    ("vietnam", "VN"),
    ("philippines", "PH"),
    ("manila", "PH"),
    ("indonesia", "ID"),
    ("jakarta", "ID"),
    ("macau", "MO"),
    ("macao", "MO"),
    ("brazil", "BR"),
    ("argentina", "AR"),
    ("dubai", "AE"),
    ("israel", "IL"),
    ("italy", "IT"),
    ("milan", "IT"),
    ("spain", "ES"),
    ("madrid", "ES"),
    ("switzerland", "CH"),
    ("zurich", "CH"),
    ("sweden", "SE"),
    ("poland", "PL"),
    ("ireland", "IE"),
    ("dublin", "IE"),
    ("ukraine", "UA"),
    ("kazakhstan", "KZ"),
    ("mexico", "MX"),
    ("new zealand", "NZ"),
];

/// 大写 ISO 代码白名单。不收全量 ISO：CF（Cloudflare）、CN（CN2 线路）这类常见缩写会误判。
const ISO: &[(&str, &str)] = &[
    ("HK", "HK"),
    ("HKG", "HK"),
    ("TW", "TW"),
    ("TWN", "TW"),
    ("JP", "JP"),
    ("JPN", "JP"),
    ("SG", "SG"),
    ("SGP", "SG"),
    ("US", "US"),
    ("USA", "US"),
    ("KR", "KR"),
    ("KOR", "KR"),
    ("GB", "GB"),
    ("UK", "GB"),
    ("GBR", "GB"),
    ("DE", "DE"),
    ("DEU", "DE"),
    ("FR", "FR"),
    ("FRA", "FR"),
    ("NL", "NL"),
    ("NLD", "NL"),
    ("CA", "CA"),
    ("CAN", "CA"),
    ("AU", "AU"),
    ("AUS", "AU"),
    ("RU", "RU"),
    ("RUS", "RU"),
    ("IN", "IN"),
    ("IND", "IN"),
    ("TR", "TR"),
    ("TUR", "TR"),
    ("MY", "MY"),
    ("MYS", "MY"),
    ("TH", "TH"),
    ("THA", "TH"),
    ("VN", "VN"),
    ("VNM", "VN"),
    ("PH", "PH"),
    ("PHL", "PH"),
    ("ID", "ID"),
    ("IDN", "ID"),
    ("MO", "MO"),
    ("MAC", "MO"),
    ("BR", "BR"),
    ("BRA", "BR"),
    ("AR", "AR"),
    ("ARG", "AR"),
    ("AE", "AE"),
    ("ARE", "AE"),
    ("IT", "IT"),
    ("ITA", "IT"),
    ("ES", "ES"),
    ("ESP", "ES"),
    ("CH", "CH"),
    ("CHE", "CH"),
];

/// 地区代码 → 中文名，给自动创建的地区组起名用。与前端 `REGION_NAMES`（src/lib/subscription.ts）保持一致；
/// 国旗 emoji 能识别出任意代码，不在表里的由调用方直接用代码。
const NAMES: &[(&str, &str)] = &[
    ("HK", "香港"),
    ("TW", "台湾"),
    ("JP", "日本"),
    ("SG", "新加坡"),
    ("US", "美国"),
    ("KR", "韩国"),
    ("GB", "英国"),
    ("DE", "德国"),
    ("FR", "法国"),
    ("NL", "荷兰"),
    ("CA", "加拿大"),
    ("AU", "澳大利亚"),
    ("RU", "俄罗斯"),
    ("IN", "印度"),
    ("TR", "土耳其"),
    ("MY", "马来西亚"),
    ("TH", "泰国"),
    ("VN", "越南"),
    ("PH", "菲律宾"),
    ("ID", "印度尼西亚"),
    ("MO", "澳门"),
    ("BR", "巴西"),
    ("AR", "阿根廷"),
    ("CL", "智利"),
    ("MX", "墨西哥"),
    ("AE", "阿联酋"),
    ("IL", "以色列"),
    ("IT", "意大利"),
    ("ES", "西班牙"),
    ("CH", "瑞士"),
    ("SE", "瑞典"),
    ("FI", "芬兰"),
    ("NO", "挪威"),
    ("DK", "丹麦"),
    ("PL", "波兰"),
    ("IE", "爱尔兰"),
    ("UA", "乌克兰"),
    ("KZ", "哈萨克斯坦"),
    ("NZ", "新西兰"),
    ("ZA", "南非"),
    ("NG", "尼日利亚"),
    ("EG", "埃及"),
    ("SA", "沙特阿拉伯"),
    ("PK", "巴基斯坦"),
    ("BD", "孟加拉国"),
    ("KH", "柬埔寨"),
    ("MN", "蒙古"),
    ("AT", "奥地利"),
    ("BE", "比利时"),
    ("PT", "葡萄牙"),
    ("CZ", "捷克"),
    ("HU", "匈牙利"),
    ("RO", "罗马尼亚"),
    ("GR", "希腊"),
    ("IS", "冰岛"),
    ("PE", "秘鲁"),
    ("CO", "哥伦比亚"),
    ("CN", "中国大陆"),
];

pub fn name_zh(code: &str) -> Option<&'static str> {
    NAMES
        .iter()
        .find(|(c, _)| c.eq_ignore_ascii_case(code))
        .map(|(_, name)| *name)
}

pub fn detect(name: &str) -> Option<String> {
    if let Some(code) = flag(name) {
        return Some(code);
    }
    if let Some(code) = earliest(name, ZH, |_, _| true) {
        return Some(code.to_owned());
    }
    let lower = name.to_ascii_lowercase();
    if let Some(code) = earliest(&lower, EN, |s, (start, end)| word_bounded(s, start, end)) {
        return Some(code.to_owned());
    }
    iso_token(name).map(str::to_owned)
}

/// 第一对 Regional Indicator 字符（国旗 emoji）换算成两个字母。
fn flag(name: &str) -> Option<String> {
    const BASE: u32 = 0x1F1E6;
    let mut prev: Option<u32> = None;
    for c in name.chars() {
        let cp = c as u32;
        if (BASE..BASE + 26).contains(&cp) {
            if let Some(first) = prev {
                let letter = |v: u32| char::from(b'A' + (v - BASE) as u8);
                return Some([letter(first), letter(cp)].iter().collect());
            }
            prev = Some(cp);
        } else {
            prev = None;
        }
    }
    None
}

fn earliest(
    haystack: &str,
    table: &[(&str, &'static str)],
    accept: impl Fn(&str, (usize, usize)) -> bool,
) -> Option<&'static str> {
    // (起始位置, 关键词长度的相反数) 最小者胜：位置靠前优先，同位置时长的优先
    let mut best: Option<(usize, std::cmp::Reverse<usize>, &'static str)> = None;
    for (keyword, code) in table {
        for (start, _) in haystack.match_indices(keyword) {
            let end = start + keyword.len();
            if !accept(haystack, (start, end)) {
                continue;
            }
            let candidate = (start, std::cmp::Reverse(keyword.len()), *code);
            if best.is_none_or(|b| (candidate.0, candidate.1) < (b.0, b.1)) {
                best = Some(candidate);
            }
            break;
        }
    }
    best.map(|(_, _, code)| code)
}

fn word_bounded(s: &str, start: usize, end: usize) -> bool {
    let before = s[..start].chars().next_back();
    let after = s[end..].chars().next();
    !before.is_some_and(|c| c.is_ascii_alphabetic())
        && !after.is_some_and(|c| c.is_ascii_alphabetic())
}

/// 名字里第一个「整段全是大写 ASCII 字母、长度 2–3、在白名单里」的字母串。
fn iso_token(name: &str) -> Option<&'static str> {
    let bytes = name.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_alphabetic() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
        let token = &name[start..i];
        if (2..=3).contains(&token.len())
            && token.bytes().all(|b| b.is_ascii_uppercase())
            && let Some((_, code)) = ISO.iter().find(|(k, _)| *k == token)
        {
            return Some(code);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(name: &str) -> Option<String> {
        detect(name)
    }

    #[test]
    fn acceptance_examples() {
        assert_eq!(d("🇯🇵 日本 01").as_deref(), Some("JP"));
        assert_eq!(d("JP-Tokyo").as_deref(), Some("JP"));
        assert_eq!(d("新加坡 IPLC").as_deref(), Some("SG"));
    }

    #[test]
    fn flag_wins_over_text() {
        // 机场把台湾节点标成美国旗的情况不纠正：以旗为准，行为可预期
        assert_eq!(d("🇺🇸 香港 01").as_deref(), Some("US"));
        assert_eq!(d("🇬🇧 London").as_deref(), Some("GB"));
    }

    #[test]
    fn earliest_chinese_keyword_wins() {
        assert_eq!(d("香港-日本 中转").as_deref(), Some("HK"));
        assert_eq!(d("沪日专线 日本 02").as_deref(), Some("JP"));
        assert_eq!(d("中国香港 HKBN").as_deref(), Some("HK"));
    }

    #[test]
    fn longest_keyword_wins_at_same_position() {
        assert_eq!(d("印度尼西亚 01").as_deref(), Some("ID"));
        assert_eq!(d("印度 孟买").as_deref(), Some("IN"));
    }

    #[test]
    fn english_names_are_word_bounded_and_case_insensitive() {
        assert_eq!(d("Tokyo01 Premium").as_deref(), Some("JP"));
        assert_eq!(d("hong kong 3x").as_deref(), Some("HK"));
        assert_eq!(d("Los Angeles BGP").as_deref(), Some("US"));
        // 「indiana」不能被识别成 india
        assert_eq!(d("indiana node"), None);
    }

    #[test]
    fn iso_codes_need_uppercase_and_letter_boundaries() {
        assert_eq!(d("JP01").as_deref(), Some("JP"));
        assert_eq!(d("node-SGP-3").as_deref(), Some("SG"));
        assert_eq!(d("UK 02").as_deref(), Some("GB"));
        assert_eq!(d("RUSSIA").as_deref(), Some("RU"));
        assert_eq!(d("RUSSIAN"), None);
        assert_eq!(d("plugin in use"), None);
        assert_eq!(d("CN2 GIA"), None);
        assert_eq!(d("CF 优选"), None);
    }

    #[test]
    fn every_code_the_keyword_tables_can_produce_has_a_chinese_name() {
        // 文字识别出的地区都要起得出中文组名；只有国旗 emoji 带来的冷门代码才允许没有
        for (_, code) in ZH.iter().chain(EN).chain(ISO) {
            assert!(name_zh(code).is_some(), "{code} 缺中文名");
        }
        assert_eq!(name_zh("jp"), Some("日本"));
        assert_eq!(name_zh("ZZ"), None);
    }

    #[test]
    fn unknown_names_have_no_region() {
        assert_eq!(d("IPLC 01"), None);
        assert_eq!(d(""), None);
        // 单个 Regional Indicator 不构成国旗
        assert_eq!(d("🇯 x"), None);
    }
}
