// Her own browser (2026-12-09): the system WebView (WebView2 on Windows, Chromium) embedded through wry.
// One window, hidden until shown; her own profile folder; CDP on 127.0.0.1:<port> so her harness drives it.
// Commands on stdin, one per line: show | hide | quit. Lines on stdout: "ready port=<port>", "shown", "hidden".
// Usage: altair-webview.exe <port> <profile dir> [proxy, e.g. socks5://127.0.0.1:9050] [title]
use std::io::BufRead;
use tao::{
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::WindowBuilder,
};
use wry::{WebContext, WebViewBuilder};

#[derive(Debug)]
enum Cmd { Show, Hide, Quit }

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
                Ok(l) if l == "show" => Cmd::Show,
                Ok(l) if l == "hide" => Cmd::Hide,
                Ok(l) if l == "quit" => Cmd::Quit,
                Ok(_) => continue,
                Err(_) => Cmd::Quit,
            };
            if proxy_loop.send_event(cmd).is_err() { break; }
        }
        let _ = proxy_loop.send_event(Cmd::Quit); // her app went away: so does the browser
    });

    let window = WindowBuilder::new()
        .with_title(title)
        .with_inner_size(tao::dpi::LogicalSize::new(1180.0, 820.0))
        .with_visible(false)
        .build(&event_loop)
        .expect("window");
    let mut ctx = WebContext::new(Some(profile.into()));
    let _webview = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_url("about:blank")
        .build(&window)?;
    println!("ready port={port}");

    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            // closing the window only hides it: her browser stays for her work
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => { window.set_visible(false); println!("hidden"); }
            Event::UserEvent(Cmd::Show) => { window.set_visible(true); window.set_focus(); println!("shown"); }
            Event::UserEvent(Cmd::Hide) => { window.set_visible(false); println!("hidden"); }
            Event::UserEvent(Cmd::Quit) => *flow = ControlFlow::Exit,
            _ => {}
        }
    });
}
