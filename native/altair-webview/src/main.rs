// Her own browser (2026-12-09): the system WebView (WebView2 on Windows, Chromium) embedded through wry.
// Keep the host hidden. The app displays and controls the page through loopback CDP.
// Send "tab <id>", "close <id>", or "quit" on stdin.
// Usage: altair-webview.exe <port> <profile dir> [proxy, e.g. socks5://127.0.0.1:9050] [title]
use std::{collections::HashMap, io::BufRead};
use tao::{
    dpi::{LogicalPosition, LogicalSize},
    event::Event,
    event_loop::{ControlFlow, EventLoopBuilder},
    window::WindowBuilder,
};
use wry::{NewWindowResponse, WebContext, WebViewBuilder};
#[cfg(windows)]
use wry::{WebViewBuilderExtWindows, WebViewExtWindows};

#[derive(Debug)]
enum Cmd { OpenTab(String), CloseTab(String), Quit }

fn tab_command(line: &str) -> Option<Cmd> {
    let (action, id) = line.split_once(' ')?;
    if id.len() != 36 || !id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
        return None;
    }
    match action {
        "tab" => Some(Cmd::OpenTab(id.into())),
        "close" => Some(Cmd::CloseTab(id.into())),
        _ => None,
    }
}

fn main() -> wry::Result<()> {
    let mut args = std::env::args().skip(1);
    let port = args.next().unwrap_or_else(|| "9333".into());
    let profile = args.next().unwrap_or_else(|| r"D:\Capri\webview-pilot\profile".into());
    let proxy = args.next().filter(|p| !p.is_empty() && p != "-");
    let title = args.next().unwrap_or_else(|| "Браузер Альтаир".into());
    // CDP for her harness; no autoplay without a gesture (a background video bloated the old browser);
    // a proxy only for the Tor instance, with DNS through it too
    let mut extra = format!(
        "--remote-debugging-port={port} --remote-allow-origins=http://127.0.0.1 --autoplay-policy=user-gesture-required --disable-blink-features=AutomationControlled"
    );
    if let Some(p) = &proxy {
        extra.push_str(&format!(" --proxy-server={p} --host-resolver-rules=\"MAP * ~NOTFOUND , EXCLUDE 127.0.0.1\""));
    }
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", extra);

    let event_loop = EventLoopBuilder::<Cmd>::with_user_event().build();
    let proxy_loop = event_loop.create_proxy();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let cmd = match line.map(|l| l.trim().to_lowercase()) {
                Ok(l) if l == "quit" => Cmd::Quit,
                Ok(l) => match tab_command(&l) {
                    Some(cmd) => cmd,
                    None => continue,
                },
                Err(_) => Cmd::Quit,
            };
            if proxy_loop.send_event(cmd).is_err() { break; }
        }
        let _ = proxy_loop.send_event(Cmd::Quit); // her app went away: so does the browser
    });

    let window = WindowBuilder::new()
        .with_title(title)
        .with_inner_size(LogicalSize::new(1180.0, 820.0))
        .with_visible(false)
        .build(&event_loop)
        .expect("window");
    let mut ctx = WebContext::new(Some(profile.into()));
    let anchor = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_url("about:blank")
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .build(&window)?;
    println!("ready port={port}");
    let mut tabs = HashMap::new();

    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        let _keep_alive = &anchor;
        match event {
            Event::UserEvent(Cmd::OpenTab(id)) => {
                let builder = WebViewBuilder::new_with_web_context(&mut ctx)
                    .with_url(format!("about:blank#altair-tab-{id}"))
                    .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
                    .with_bounds(wry::Rect {
                        position: LogicalPosition::new(0, 0).into(),
                        size: LogicalSize::new(1180, 820).into(),
                    });
                #[cfg(windows)]
                let builder = builder.with_environment(anchor.environment());
                if let Ok(tab) = builder.build_as_child(&window) {
                    tabs.insert(id, tab);
                }
            }
            Event::UserEvent(Cmd::CloseTab(id)) => {
                tabs.remove(&id);
            }
            Event::UserEvent(Cmd::Quit) => *flow = ControlFlow::Exit,
            _ => {}
        }
    });
}
