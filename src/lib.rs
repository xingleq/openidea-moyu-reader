use openidea_plugin::views::{View, ViewEvent, Viewport, Views};
use openidea_plugin::{Error, Invocation, Plugin, host, register_plugin};
use serde_json::{Value, json};

const VIEW: &str = "reader";
const SETTINGS: &str = "reader-settings";
const BOOK: &str = "book:";
const NOTE: &str = "note:";
const POSITION: &str = "position:";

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

fn process(request: &Value) -> Result<Value, Error> {
    match request["op"].as_str().unwrap_or_default() {
        "init" => {
            let config = host::storage::get(SETTINGS)?;
            let shelf = stored_entries(BOOK, |key| key.ends_with(":meta"))?;
            let notes = stored_entries(NOTE, |_| true)?;
            let positions = stored_entries(POSITION, |_| true)?;
            Ok(
                json!({ "settings": config.and_then(|s| serde_json::from_str::<Value>(&s).ok()), "shelf": shelf, "notes": notes, "positions": positions }),
            )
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
}
