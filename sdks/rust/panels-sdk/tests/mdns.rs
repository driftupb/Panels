use panels_sdk::mdns::{build_mdns_response, mdns_packet, MdnsConfig};
use panels_sdk::{AuthConfig, PanelsRobot, PanelsRobotConfig};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::Arc;

fn fixtures() -> Value {
    serde_json::from_str(include_str!("../../../../protocol/fixtures.json")).unwrap()
}

fn fixture_robot() -> Arc<PanelsRobot> {
    let fixtures = fixtures();
    let info = fixtures["info"].clone();
    let manifest = fixtures["manifest"].clone();
    let mut config = PanelsRobotConfig::new(move || info.clone(), move || manifest.clone());
    config.auth = AuthConfig::none();
    Arc::new(PanelsRobot::new(config))
}

fn read_name(packet: &[u8], mut pos: usize) -> (String, usize) {
    let mut labels = Vec::new();
    loop {
        let len = packet[pos] as usize;
        pos += 1;
        if len == 0 {
            break;
        }
        if len & 0xC0 == 0xC0 {
            let pointer = (((len & 0x3F) as usize) << 8) | packet[pos] as usize;
            pos += 1;
            let (rest, _) = read_name(packet, pointer);
            labels.push(rest);
            break;
        }
        labels.push(String::from_utf8_lossy(&packet[pos..pos + len]).into_owned());
        pos += len;
    }
    (labels.join("."), pos)
}

#[test]
fn mdns_response_advertises_panels_service_records() {
    let robot = fixture_robot();
    let packet = build_mdns_response(&robot, 8080, None, Some(Ipv4Addr::new(192, 168, 1, 50)), 120);
    assert_eq!(&packet[2..4], &0x8400u16.to_be_bytes());
    assert_eq!(u16::from_be_bytes([packet[4], packet[5]]), 0);
    assert_eq!(u16::from_be_bytes([packet[6], packet[7]]), 4);

    let mut pos = 12usize;
    let mut records: Vec<(String, u16, Vec<u8>)> = Vec::new();
    for _ in 0..4 {
        let (owner, next) = read_name(&packet, pos);
        pos = next;
        let rtype = u16::from_be_bytes([packet[pos], packet[pos + 1]]);
        let class = u16::from_be_bytes([packet[pos + 2], packet[pos + 3]]);
        let ttl = u32::from_be_bytes([packet[pos + 4], packet[pos + 5], packet[pos + 6], packet[pos + 7]]);
        let rdlen = u16::from_be_bytes([packet[pos + 8], packet[pos + 9]]) as usize;
        assert_eq!(class, 1);
        assert_eq!(ttl, 120);
        let rdata_start = pos + 10;
        let rdata = packet[rdata_start..rdata_start + rdlen].to_vec();
        pos = rdata_start + rdlen;
        records.push((owner, rtype, rdata));
    }
    assert_eq!(pos, packet.len());

    // PTR: _panels._tcp.local -> fixture-robot._panels._tcp.local
    let (owner, rtype, rdata) = &records[0];
    assert_eq!(owner, "_panels._tcp.local");
    assert_eq!(*rtype, 12);
    assert_eq!(read_name(rdata, 0).0, "fixture-robot._panels._tcp.local");

    // SRV: instance -> fixture-robot.local:8080
    let (owner, rtype, rdata) = &records[1];
    assert_eq!(owner, "fixture-robot._panels._tcp.local");
    assert_eq!(*rtype, 33);
    assert_eq!(u16::from_be_bytes([rdata[4], rdata[5]]), 8080);
    assert_eq!(read_name(rdata, 6).0, "fixture-robot.local");

    // TXT: key=value records used by the app discovery parser.
    let (owner, rtype, rdata) = &records[2];
    assert_eq!(owner, "fixture-robot._panels._tcp.local");
    assert_eq!(*rtype, 16);
    let mut txt = HashMap::new();
    let mut txt_pos = 0;
    while txt_pos < rdata.len() {
        let len = rdata[txt_pos] as usize;
        txt_pos += 1;
        let entry = String::from_utf8_lossy(&rdata[txt_pos..txt_pos + len]).into_owned();
        txt_pos += len;
        if let Some((key, value)) = entry.split_once('=') {
            txt.insert(key.to_string(), value.to_string());
        }
    }
    assert_eq!(txt.get("id").map(String::as_str), Some("fixture-robot"));
    assert_eq!(txt.get("name").map(String::as_str), Some("Fixture Robot"));
    assert_eq!(txt.get("edition").map(String::as_str), Some("Fixture Edition"));
    assert_eq!(txt.get("assetsVersion").map(String::as_str), Some("fixture-1"));
    assert_eq!(txt.get("auth").map(String::as_str), Some("none"));
    assert_eq!(txt.get("protocolVersion").map(String::as_str), Some("1"));

    // A: fixture-robot.local -> 192.168.1.50
    let (owner, rtype, rdata) = &records[3];
    assert_eq!(owner, "fixture-robot.local");
    assert_eq!(*rtype, 1);
    assert_eq!(rdata, &vec![192, 168, 1, 50]);
}

#[test]
fn mdns_packet_uses_configured_host_ip_and_path_exports() {
    let robot = fixture_robot();
    let config = MdnsConfig {
        enabled: false,
        multicast_target: "224.0.0.251:5353".into(),
        hostname: Some("custom.local".into()),
        ip: Some(Ipv4Addr::new(10, 0, 0, 7)),
        interval_ms: 100,
        ttl_secs: 30,
    };
    let packet = mdns_packet(&robot, 4102, &config);
    let (_, srv_type, srv) = {
        // Find the SRV record by walking the packet.
        let mut pos = 12usize;
        let mut found = (String::new(), 0u16, Vec::new());
        for _ in 0..4 {
            let (owner, next) = read_name(&packet, pos);
            pos = next;
            let rtype = u16::from_be_bytes([packet[pos], packet[pos + 1]]);
            let rdlen = u16::from_be_bytes([packet[pos + 8], packet[pos + 9]]) as usize;
            let start = pos + 10;
            if rtype == 33 {
                found = (owner, rtype, packet[start..start + rdlen].to_vec());
            }
            pos = start + rdlen;
        }
        found
    };
    assert_eq!(srv_type, 33);
    assert_eq!(read_name(&srv, 6).0, "custom.local");
    // start_mdns is disabled in this config and must not spawn.
    let handle = panels_sdk::start_mdns(robot, 4102, config).unwrap();
    assert!(handle.is_none());
    let _ = json!({});
}
