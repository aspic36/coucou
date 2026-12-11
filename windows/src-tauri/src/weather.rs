// The weather behind the launch routine, the Today card and the chat tool:
// Open-Meteo, no key. The place is the one saved in Settings → General; the
// defaults are Porto-Novo. Nothing is stored here, every look asks the API.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::net;
use crate::settings::Settings;

pub const DEFAULT_CITY: &str = "Porto-Novo";
pub const DEFAULT_LAT: f64 = 6.4969;
pub const DEFAULT_LON: f64 = 2.6283;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Now {
    pub city: String,
    /// Celsius, rounded to one decimal by the caller when it is shown.
    pub temperature: f64,
    pub apparent: f64,
    pub code: u64,
    pub icon: String,
    pub label: String,
    pub high: f64,
    pub low: f64,
    /// Percent, 0–100.
    pub rain: u64,
    /// Milliseconds since the epoch.
    pub updated: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub name: String,
    pub country: String,
    pub admin1: String,
    pub latitude: f64,
    pub longitude: f64,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn client(url: &reqwest::Url) -> Result<reqwest::Client, String> {
    net::client(url, Duration::from_secs(30)).map_err(|e| e.to_string())
}

pub async fn current(settings: &Settings) -> Result<Now, String> {
    let city = if settings.weather_city.trim().is_empty() {
        DEFAULT_CITY.to_string()
    } else {
        settings.weather_city.trim().to_string()
    };
    let lat = if settings.weather_lat.is_finite() && settings.weather_lat.abs() <= 90.0 {
        settings.weather_lat
    } else {
        DEFAULT_LAT
    };
    let lon = if settings.weather_lon.is_finite() && settings.weather_lon.abs() <= 180.0 {
        settings.weather_lon
    } else {
        DEFAULT_LON
    };
    let url = reqwest::Url::parse(&format!(
        "https://api.open-meteo.com/v1/forecast?latitude={lat:.4}&longitude={lon:.4}\
         &current=temperature_2m,apparent_temperature,weather_code,is_day\
         &daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max\
         &forecast_days=1&timezone=auto"
    ))
    .map_err(|e| e.to_string())?;
    let response = client(&url)?.get(url).send().await.map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("Open-Meteo answered {}", response.status()));
    }
    let body = net::read_capped(response, 128_000).await?;
    let value: Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    parse(&city, &value, now_ms())
}

fn parse(city: &str, value: &Value, now: u64) -> Result<Now, String> {
    let current = &value["current"];
    let temperature = current["temperature_2m"].as_f64().ok_or("No temperature in the weather answer.")?;
    let apparent = current["apparent_temperature"].as_f64().unwrap_or(temperature);
    let code = current["weather_code"].as_u64().unwrap_or(0);
    let day = current["is_day"].as_u64().unwrap_or(1) == 1;
    let (icon, label) = words(code, day);
    let daily = &value["daily"];
    let high = daily["temperature_2m_max"][0].as_f64().unwrap_or(temperature);
    let low = daily["temperature_2m_min"][0].as_f64().unwrap_or(temperature);
    let rain = daily["precipitation_probability_max"][0].as_u64().unwrap_or(0).min(100);
    Ok(Now {
        city: city.to_string(),
        temperature,
        apparent,
        code,
        icon: icon.to_string(),
        label: label.to_string(),
        high,
        low,
        rain,
        updated: now,
    })
}

/// One line for the launch routine and the chat: "☀️ 28 °C à Porto-Novo — ciel dégagé".
pub fn brief(now: &Now) -> String {
    format!("{} {:.0} °C à {} — {}", now.icon, now.temperature, now.city, now.label)
}

pub async fn search(query: &str) -> Result<Vec<Place>, String> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let mut url = reqwest::Url::parse("https://geocoding-api.open-meteo.com/v1/search")
        .map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("name", query)
        .append_pair("count", "6")
        .append_pair("language", "fr")
        .append_pair("format", "json");
    let response = client(&url)?.get(url).send().await.map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("Open-Meteo answered {}", response.status()));
    }
    let body = net::read_capped(response, 256_000).await?;
    let value: Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let mut places = Vec::new();
    if let Some(results) = value["results"].as_array() {
        for result in results {
            let Some(name) = result["name"].as_str() else { continue };
            let (Some(latitude), Some(longitude)) = (result["latitude"].as_f64(), result["longitude"].as_f64()) else {
                continue;
            };
            places.push(Place {
                name: name.to_string(),
                country: result["country"].as_str().unwrap_or("").to_string(),
                admin1: result["admin1"].as_str().unwrap_or("").to_string(),
                latitude,
                longitude,
            });
        }
    }
    Ok(places)
}

/// Open-Meteo's WMO codes, in the words of a friend.
pub fn words(code: u64, day: bool) -> (&'static str, &'static str) {
    match code {
        0 => (if day { "☀️" } else { "🌙" }, "ciel dégagé"),
        1 | 2 => ("🌤", "peu nuageux"),
        3 => ("☁️", "nuageux"),
        45 | 48 => ("🌫", "brouillard"),
        51 | 53 | 55 | 56 | 57 => ("🌦", "bruine"),
        61 | 63 | 65 | 66 | 67 => ("🌧", "pluie"),
        71 | 73 | 75 | 77 => ("❄️", "neige"),
        80 | 81 | 82 => ("🌦", "averses"),
        95 | 96 | 99 => ("⛈", "orage"),
        _ => ("🌡", "temps calme"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn weather_codes_speak_french() {
        assert_eq!(words(0, true), ("☀️", "ciel dégagé"));
        assert_eq!(words(0, false), ("🌙", "ciel dégagé"));
        assert_eq!(words(63, true).1, "pluie");
        assert_eq!(words(95, true).1, "orage");
        assert_eq!(words(4242, true), ("🌡", "temps calme"));
    }

    #[test]
    fn the_answer_is_read_with_its_today_values() {
        let value = json!({
            "current": { "temperature_2m": 28.4, "apparent_temperature": 31.0, "weather_code": 2, "is_day": 1 },
            "daily": {
                "temperature_2m_max": [32.1],
                "temperature_2m_min": [24.0],
                "precipitation_probability_max": [40]
            }
        });
        let now = parse("Porto-Novo", &value, 10).unwrap();
        assert_eq!(now.city, "Porto-Novo");
        assert_eq!(now.icon, "🌤");
        assert_eq!(now.high, 32.1);
        assert_eq!(now.low, 24.0);
        assert_eq!(now.rain, 40);
        assert!(brief(&now).contains("28 °C à Porto-Novo"));
    }

    #[test]
    fn a_percentage_above_a_hundred_is_clamped() {
        let value = json!({
            "current": { "temperature_2m": 10 },
            "daily": { "precipitation_probability_max": [140] }
        });
        assert_eq!(parse("X", &value, 0).unwrap().rain, 100);
    }
}
