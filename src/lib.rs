use openidea_plugin::views::{View, ViewEvent, Viewport, Views};
use openidea_plugin::{Error, HttpRequest, Invocation, Plugin, host, register_plugin};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

const VIEW: &str = "reader";
const SETTINGS: &str = "reader-settings";
const BOOK: &str = "book:";
const NOTE: &str = "note:";
const POSITION: &str = "position:";
const WEREAD_BIND: &str = "weread:bind:";
const WEREAD_CACHE: &str = "weread:marks:";
const WEREAD_SECRET: &str = "weread-cookie";
const WEREAD_CACHE_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const WEREAD_CACHE_MAX_BYTES: usize = 180_000;
const WEREAD_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Default)]
pub struct Reader;

fn post(message: Value) -> Result<(), Error> {
    host::post_view_message(VIEW, &message.to_string())
}

impl Plugin for Reader {
    fn run_command(
        &mut self,
        id: &str,
        _: &Invocation,
        _: Option<&str>,
    ) -> Result<Option<String>, Error> {
        if id != "boss-toggle" {
            return Err(Error::NotFound(id.into()));
        }
        post(json!({ "event": "boss-toggle" }))?;
        Ok(None)
    }
}

fn book_key(request: &Value) -> Result<String, Error> {
    let book = entry_id(&request["book"])?;
    Ok(format!("{BOOK}{book}:"))
}

fn entry_id(value: &Value) -> Result<&str, Error> {
    value
        .as_str()
        .filter(|id| id.len() == 24 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| "Invalid entry ID".into())
}

fn weread_book_id(value: &Value) -> Result<&str, Error> {
    value
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 64
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        })
        .ok_or_else(|| "Invalid WeRead bookId".into())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for ch in text.chars().take(max_chars) {
        out.push(ch);
    }
    out
}

fn percent_encode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len() * 3);
    for byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            out.push('%');
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

fn stored_entries(prefix: &str, include: impl Fn(&str) -> bool) -> Result<Vec<Value>, Error> {
    let mut entries = Vec::new();
    for key in host::storage::keys(prefix)?
        .into_iter()
        .filter(|key| include(key))
    {
        if let Some(value) = host::storage::get(&key)?
            && let Ok(entry) = serde_json::from_str(&value)
        {
            entries.push(entry);
        }
    }
    Ok(entries)
}

fn weread_get(url: &str, with_cookie: bool) -> Result<Value, Error> {
    let mut req = HttpRequest::get(url)
        .header("User-Agent", WEREAD_USER_AGENT)
        .header("Accept", "application/json, text/plain, */*")
        .header("Accept-Language", "zh-CN,zh;q=0.9")
        .header("Referer", "https://weread.qq.com/");
    if with_cookie {
        req = req.header("Cookie", "{{secret:weread-cookie}}");
    }
    req.timeout_ms = Some(12_000);
    let response = host::fetch(&req)?;
    if matches!(response.status, 401 | 403) {
        return Ok(json!({ "errCode": -2010 }));
    }
    if !(200..300).contains(&response.status) {
        return Err(format!("微信读书请求失败（HTTP {}）", response.status).into());
    }
    let body = response.text();
    serde_json::from_str::<Value>(&body).map_err(|_| "微信读书返回了无法解析的数据。".into())
}

fn is_weread_auth_error(data: &Value) -> bool {
    let code = data["errCode"]
        .as_i64()
        .or_else(|| data["errcode"].as_i64());
    if matches!(code, Some(-2010 | -2012 | -2013)) {
        return true;
    }
    data.as_object().is_some_and(|map| map.is_empty())
}

fn weread_search(request: &Value) -> Result<Value, Error> {
    let raw = request["keyword"].as_str().unwrap_or_default().trim();
    if raw.is_empty() {
        return Err("请输入搜索关键词。".into());
    }
    let keyword = truncate_chars(raw, 80);
    let url = format!(
        "https://weread.qq.com/web/search/global?keyword={}&maxIdx=0&fragmentSize=120&count=12",
        percent_encode(&keyword)
    );
    let data = weread_get(&url, false)?;
    let mut books = Vec::new();
    if let Some(list) = data["books"].as_array() {
        for entry in list.iter().take(12) {
            let info = if entry["bookInfo"].is_object() {
                &entry["bookInfo"]
            } else {
                entry
            };
            let Some(book_id) = info["bookId"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let title = info["title"].as_str().unwrap_or_default().trim();
            if title.is_empty() {
                continue;
            }
            books.push(json!({
                "bookId": book_id,
                "title": truncate_chars(title, 120),
                "author": truncate_chars(info["author"].as_str().unwrap_or_default().trim(), 80),
                "intro": truncate_chars(info["intro"].as_str().unwrap_or_default().trim(), 180),
            }));
        }
    }
    Ok(json!({ "books": books }))
}

fn weread_bestmarks(request: &Value) -> Result<Value, Error> {
    let book_id = weread_book_id(&request["bookId"])?;
    let force = request["force"].as_bool().unwrap_or(false);
    let cache_key = format!("{WEREAD_CACHE}{book_id}");
    let now = now_ms();
    if !force
        && let Some(cached) = host::storage::get(&cache_key)?
        && let Ok(parsed) = serde_json::from_str::<Value>(&cached)
        && parsed["fetchedAt"]
            .as_u64()
            .is_some_and(|at| now.saturating_sub(at) < WEREAD_CACHE_TTL_MS)
    {
        return Ok(parsed);
    }

    let url = format!("https://weread.qq.com/web/book/bestbookmarks?bookId={book_id}");
    let data = weread_get(&url, false)?;
    let root = if data["bestBookMarks"].is_object() {
        &data["bestBookMarks"]
    } else {
        &data
    };

    let chapters: Vec<Value> = root["chapters"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|item| {
                    let uid = item["chapterUid"].as_u64()?;
                    let title = item["title"].as_str().unwrap_or_default().trim();
                    Some(json!({
                        "chapterUid": uid,
                        "title": truncate_chars(title, 120),
                    }))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut items: Vec<(u64, Value)> = root["items"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|item| {
                    let text = item["markText"].as_str()?.trim();
                    if text.is_empty() {
                        return None;
                    }
                    let count = item["totalCount"].as_u64().unwrap_or(0);
                    let id = item["bookmarkId"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned();
                    let range = item["range"].as_str().unwrap_or_default().to_owned();
                    let uid = item["chapterUid"].as_u64().unwrap_or(0);
                    Some((
                        count,
                        json!({
                            "bookmarkId": id,
                            "chapterUid": uid,
                            "range": range,
                            "markText": truncate_chars(text, 400),
                            "totalCount": count,
                        }),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();

    items.sort_by(|a, b| b.0.cmp(&a.0));
    let compacted: Vec<Value> = items.into_iter().take(500).map(|(_, v)| v).collect();
    let total_count = root["totalCount"]
        .as_u64()
        .unwrap_or(compacted.len() as u64);

    let mut payload = json!({
        "bookId": book_id,
        "fetchedAt": now,
        "totalCount": total_count,
        "chapters": chapters,
        "items": compacted,
    });
    let mut encoded = payload.to_string();
    while encoded.len() > WEREAD_CACHE_MAX_BYTES {
        let Some(list) = payload["items"].as_array_mut() else {
            break;
        };
        if list.len() <= 20 {
            break;
        }
        let next_len = list.len() * 3 / 4;
        list.truncate(next_len);
        encoded = payload.to_string();
    }
    if encoded.len() <= WEREAD_CACHE_MAX_BYTES {
        let _ = host::storage::set(&cache_key, &encoded);
    }
    Ok(payload)
}

fn weread_reviews(request: &Value) -> Result<Value, Error> {
    let book_id = weread_book_id(&request["bookId"])?;
    if !host::secret_is_set(WEREAD_SECRET) {
        return Ok(json!({ "authRequired": true, "reviews": [] }));
    }
    let max_idx = request["maxIdx"].as_u64().unwrap_or(0);
    let mut url = format!(
        "https://weread.qq.com/web/review/list?bookId={book_id}&listType=8&maxIdx={max_idx}&count=30&listMode=2&synckey=0"
    );
    if let Some(uid) = request["chapterUid"].as_u64().filter(|n| *n > 0) {
        url.push_str(&format!("&chapterUid={uid}"));
    }
    let data = weread_get(&url, true)?;
    if is_weread_auth_error(&data) {
        return Ok(json!({ "authExpired": true, "reviews": [] }));
    }
    let mut reviews = Vec::new();
    if let Some(list) = data["reviews"].as_array() {
        for entry in list.iter().take(60) {
            let item = if entry["review"].is_object() {
                &entry["review"]
            } else {
                entry
            };
            let content = item["content"].as_str().unwrap_or_default().trim();
            let quote = item["abstract"]
                .as_str()
                .or_else(|| item["markText"].as_str())
                .unwrap_or_default()
                .trim();
            if content.is_empty() && quote.is_empty() {
                continue;
            }
            let author = item["author"]["name"]
                .as_str()
                .or_else(|| item["authorV2"]["name"].as_str())
                .unwrap_or("书友")
                .trim();
            let review_id = entry["reviewId"]
                .as_str()
                .or_else(|| item["reviewId"].as_str())
                .unwrap_or_default();
            let liked = entry["likesCount"]
                .as_u64()
                .or_else(|| item["likedCount"].as_u64())
                .or_else(|| item["star"].as_u64())
                .unwrap_or(0);
            reviews.push(json!({
                "reviewId": review_id,
                "chapterUid": item["chapterUid"].as_u64().unwrap_or(0),
                "chapterTitle": truncate_chars(item["chapterTitle"].as_str().unwrap_or_default().trim(), 120),
                "range": item["range"].as_str().unwrap_or_default(),
                "abstract": truncate_chars(quote, 400),
                "content": truncate_chars(content, 1200),
                "author": truncate_chars(if author.is_empty() { "书友" } else { author }, 40),
                "createTime": item["createTime"].as_u64().unwrap_or(0),
                "likedCount": liked,
            }));
        }
    }
    let has_more = data["hasMore"].as_u64().is_some_and(|n| n > 0)
        || data["hasMore"].as_bool().unwrap_or(false);
    let total_count = data["totalCount"].as_u64().unwrap_or(reviews.len() as u64);
    Ok(json!({
        "authRequired": false,
        "authExpired": false,
        "hasMore": has_more,
        "totalCount": total_count,
        "reviews": reviews,
    }))
}

fn process(request: &Value) -> Result<Value, Error> {
    match request["op"].as_str().unwrap_or_default() {
        "init" => {
            let config = host::storage::get(SETTINGS)?;
            let shelf = stored_entries(BOOK, |key| key.ends_with(":meta"))?;
            let notes = stored_entries(NOTE, |_| true)?;
            let positions = stored_entries(POSITION, |_| true)?;
            let weread_binds = stored_entries(WEREAD_BIND, |_| true)?;
            let weread_cookie_set = host::secret_is_set(WEREAD_SECRET);
            Ok(json!({
                "settings": config.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
                "shelf": shelf,
                "notes": notes,
                "positions": positions,
                "wereadBinds": weread_binds,
                "wereadCookieSet": weread_cookie_set,
            }))
        }
        "put-position" => {
            let position = &request["value"];
            let id = entry_id(&position["book"])?;
            let at = position["at"].as_u64().ok_or("Invalid reading timestamp")?;
            if host::storage::get(&format!("{BOOK}{id}:meta"))?.is_none() {
                return Ok(Value::Null);
            }
            let key = format!("{POSITION}{id}");
            let saved = host::storage::get(&key)?
                .and_then(|value| serde_json::from_str::<Value>(&value).ok());
            if saved
                .and_then(|value| value["at"].as_u64())
                .is_some_and(|time| time > at)
            {
                return Ok(Value::Null);
            }
            let data = position.to_string();
            if data.len() > 4096 {
                return Err("Invalid reading position".into());
            }
            host::storage::set(&key, &data)?;
            Ok(Value::Null)
        }
        "put-note" => {
            let note = &request["value"];
            let id = entry_id(&note["id"])?;
            entry_id(&note["book"])?;
            let value = note.to_string();
            if value.len() > 32768 {
                return Err("Note exceeds 32 KiB".into());
            }
            host::storage::set(&format!("{NOTE}{id}"), &value)?;
            Ok(Value::Null)
        }
        "remove-note" => {
            let id = entry_id(&request["note"])?;
            host::storage::delete(&format!("{NOTE}{id}"))?;
            Ok(Value::Null)
        }
        "settings" => {
            let value = request["value"].to_string();
            if value.len() > 4096 {
                return Err("Settings exceed 4 KiB".into());
            }
            host::storage::set(SETTINGS, &value)?;
            Ok(Value::Null)
        }
        "put-part" | "get-part" => {
            let stem = book_key(request)?;
            let part = request["part"]
                .as_u64()
                .filter(|n| *n < 128)
                .ok_or("Invalid book part")?;
            let key = format!("{stem}part:{part}");
            if request["op"] == "get-part" {
                return Ok(json!(host::storage::get(&key)?.ok_or("Missing book data")?));
            }
            let value = request["value"]
                .as_str()
                .filter(|s| s.len() <= 700_000)
                .ok_or("Invalid book data")?;
            host::storage::set(&key, value)?;
            Ok(Value::Null)
        }
        "commit-book" => {
            let value = request["value"].to_string();
            if value.len() > 4096 {
                return Err("Invalid book description".into());
            }
            host::storage::set(&format!("{}meta", book_key(request)?), &value)?;
            Ok(Value::Null)
        }
        "remove-book" => {
            let stem = book_key(request)?;
            host::storage::delete(&format!("{stem}meta"))?;
            host::storage::delete(&format!("{POSITION}{}", entry_id(&request["book"])?))?;
            for key in host::storage::keys(&stem)? {
                host::storage::delete(&key)?;
            }
            Ok(Value::Null)
        }
        "weread-search" => weread_search(request),
        "weread-bind" => {
            let book = entry_id(&request["book"])?;
            let key = format!("{WEREAD_BIND}{book}");
            let value = &request["value"];
            if value.is_null() || value["bookId"].as_str().is_none_or(|s| s.is_empty()) {
                host::storage::delete(&key)?;
                return Ok(Value::Null);
            }
            weread_book_id(&value["bookId"])?;
            let encoded = value.to_string();
            if encoded.len() > 4096 {
                return Err("Invalid WeRead binding".into());
            }
            host::storage::set(&key, &encoded)?;
            Ok(Value::Null)
        }
        "weread-bestmarks" => weread_bestmarks(request),
        "weread-reviews" => weread_reviews(request),
        "weread-secret-set" => {
            let raw = request["value"].as_str().unwrap_or_default().trim();
            let cleaned = raw
                .strip_prefix("Cookie:")
                .or_else(|| raw.strip_prefix("cookie:"))
                .unwrap_or(raw)
                .trim();
            if cleaned.is_empty() {
                host::secret_delete(WEREAD_SECRET)?;
                return Ok(json!({ "set": false }));
            }
            if cleaned.len() > 16_384 || cleaned.bytes().any(|b| matches!(b, b'\r' | b'\n' | 0)) {
                return Err("Cookie 格式无效（不能包含换行或超过 16 KiB）。".into());
            }
            host::secret_set(WEREAD_SECRET, cleaned)?;
            Ok(json!({ "set": true }))
        }
        "open-weread" => {
            host::open_url("https://weread.qq.com/")?;
            Ok(Value::Null)
        }
        "open-permissions" => {
            host::open_permissions()?;
            Ok(Value::Null)
        }
        _ => Err("Unknown reader request".into()),
    }
}

impl Views for Reader {
    fn render(&mut self, view: &str, _: Option<Viewport>, _: &Invocation) -> Result<View, Error> {
        Err(Error::NotFound(view.into()))
    }

    fn handle(&mut self, view: &str, event: ViewEvent, _: &Invocation) -> Result<(), Error> {
        if view != VIEW {
            return Err(Error::NotFound(view.into()));
        }
        let ViewEvent::Message(text) = event else {
            return Ok(());
        };
        let request: Value = serde_json::from_str(&text).map_err(|_| "Invalid reader request")?;
        let id = request["id"].as_u64().ok_or("Missing request ID")?;
        match process(&request) {
            Ok(data) => post(json!({ "id": id, "value": data })),
            Err(error) => post(json!({ "id": id, "error": error.to_string() })),
        }
    }
}

register_plugin!(Reader, views);

#[cfg(test)]
mod tests {
    use super::*;
    use openidea_plugin::HttpResponse;
    use openidea_plugin::mock::MockHost;

    #[test]
    fn settings_and_shelf_round_trip() {
        let _host = MockHost::install().with_capabilities(&["storage"]);
        let book = "00112233445566778899aabb";
        process(&json!({"op":"settings", "value":{"size":22}})).unwrap();
        process(&json!({"op":"put-part", "book":book, "part":0, "value":"YWJj"})).unwrap();
        assert_eq!(process(&json!({"op":"init"})).unwrap()["shelf"], json!([]));
        process(&json!({"op":"commit-book", "book":book, "value":{"id":book}})).unwrap();
        let data = process(&json!({"op":"init"})).unwrap();
        assert_eq!(data["settings"]["size"], 22);
        assert_eq!(data["shelf"][0]["id"], book);
        assert_eq!(
            process(&json!({"op":"get-part", "book":book, "part":0})).unwrap(),
            "YWJj"
        );
        process(&json!({"op":"remove-book", "book":book})).unwrap();
        assert!(process(&json!({"op":"get-part", "book":book, "part":0})).is_err());
    }

    #[test]
    fn notes_survive_shelf_removal_and_can_be_edited() {
        let _host = MockHost::install().with_capabilities(&["storage"]);
        let book = "00112233445566778899aabb";
        let id = "112233445566778899aabbcc";
        process(&json!({"op":"commit-book","book":book,"value":{"id":book}})).unwrap();
        process(&json!({"op":"put-note","value":{"id":id,"book":book,"quote":"革命[1]","thought":"第一稿"}})).unwrap();
        process(&json!({"op":"put-note","value":{"id":id,"book":book,"quote":"革命[1]","thought":"第二稿"}})).unwrap();
        process(&json!({"op":"remove-book","book":book})).unwrap();
        let state = process(&json!({"op":"init"})).unwrap();
        assert_eq!(state["shelf"], json!([]));
        assert_eq!(state["notes"].as_array().unwrap().len(), 1);
        assert_eq!(state["notes"][0]["thought"], "第二稿");
        process(&json!({"op":"remove-note","note":id})).unwrap();
        assert_eq!(process(&json!({"op":"init"})).unwrap()["notes"], json!([]));
    }

    #[test]
    fn boss_command_signals_reader_view() {
        let host = MockHost::install().with_capabilities(&["storage"]);
        Reader
            .run_command("boss-toggle", &host.invocation(), None)
            .unwrap();
        assert_eq!(
            host.view_messages(),
            [(VIEW.into(), json!({"event":"boss-toggle"}).to_string())]
        );
    }

    #[test]
    fn weread_search_and_bestmarks_cache_round_trip() {
        let host = MockHost::install().with_capabilities(&["storage", "net:weread.qq.com"]);
        host.on_fetch(|req| {
            let body = if req.url.contains("/web/search/global") {
                json!({
                    "books": [{
                        "bookInfo": {
                            "bookId": "695233",
                            "title": "三体全集",
                            "author": "刘慈欣",
                            "intro": "科幻经典"
                        }
                    }]
                })
            } else {
                json!({
                    "bestBookMarks": {
                        "totalCount": 1,
                        "chapters": [{ "chapterUid": 94, "title": "1 科学边界" }],
                        "items": [{
                            "bookmarkId": "695233_94_1-10",
                            "chapterUid": 94,
                            "range": "1-10",
                            "markText": "给岁月以文明",
                            "totalCount": 1200
                        }]
                    }
                })
            };
            Ok(HttpResponse {
                status: 200,
                headers: vec![],
                body: body.to_string().into_bytes(),
            })
        });

        let found = process(&json!({"op": "weread-search", "keyword": "三体"})).unwrap();
        assert_eq!(found["books"][0]["bookId"], "695233");

        let marks = process(&json!({"op": "weread-bestmarks", "bookId": "695233"})).unwrap();
        assert_eq!(marks["items"][0]["markText"], "给岁月以文明");
        assert_eq!(host.requests().len(), 2);

        // Second call hits storage cache without issuing a network request.
        let cached = process(&json!({"op": "weread-bestmarks", "bookId": "695233"})).unwrap();
        assert_eq!(cached["items"][0]["totalCount"], 1200);
        assert_eq!(host.requests().len(), 2);
    }

    #[test]
    fn weread_reviews_and_bind_round_trip() {
        let host =
            MockHost::install().with_capabilities(&["storage", "net:weread.qq.com", "secrets"]);
        host.declare_secret(WEREAD_SECRET);

        let unauthed = process(&json!({"op": "weread-reviews", "bookId": "695233"})).unwrap();
        assert_eq!(unauthed["authRequired"], true);

        let set = process(&json!({"op": "weread-secret-set", "value": "Cookie: wr_skey=abc"})).unwrap();
        assert_eq!(set["set"], true);
        assert!(process(&json!({"op": "open-weread"})).is_ok());

        host.on_fetch(|req| {
            assert!(
                req.headers
                    .iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case("Cookie") && v.contains("wr_skey=abc"))
            );
            Ok(HttpResponse {
                status: 200,
                headers: vec![],
                body: json!({
                    "totalCount": 1,
                    "hasMore": false,
                    "reviews": [{
                        "reviewId": "r1",
                        "likesCount": 42,
                        "review": {
                            "chapterUid": 94,
                            "chapterTitle": "1 科学边界",
                            "range": "1-10",
                            "abstract": "给岁月以文明",
                            "content": "经典名句",
                            "author": { "name": "书友甲" },
                            "createTime": 1700000000
                        }
                    }]
                })
                .to_string()
                .into_bytes(),
            })
        });

        let reviews = process(&json!({"op": "weread-reviews", "bookId": "695233"})).unwrap();
        assert_eq!(reviews["authRequired"], false);
        assert_eq!(reviews["reviews"][0]["content"], "经典名句");
        assert_eq!(reviews["reviews"][0]["author"], "书友甲");

        let book = "00112233445566778899aabb";
        process(&json!({
            "op": "weread-bind",
            "book": book,
            "value": { "book": book, "bookId": "695233", "title": "三体", "author": "刘慈欣" }
        }))
        .unwrap();
        let state = process(&json!({"op": "init"})).unwrap();
        assert_eq!(state["wereadCookieSet"], true);
        assert_eq!(state["wereadBinds"][0]["bookId"], "695233");

        process(&json!({"op": "weread-bind", "book": book, "value": null})).unwrap();
        assert_eq!(process(&json!({"op": "init"})).unwrap()["wereadBinds"], json!([]));
    }
}
