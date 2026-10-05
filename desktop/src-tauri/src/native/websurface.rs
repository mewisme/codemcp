use std::{error::Error, io, path::PathBuf, sync::mpsc, time::Duration};

use tauri::{webview::Webview, AppHandle, LogicalPosition, LogicalSize, Manager, Url, Window};

#[cfg(target_os = "windows")]
use tauri::{webview::WebviewBuilder, WebviewUrl};
#[cfg(target_os = "windows")]
use webview2_com::{CallDevToolsProtocolMethodCompletedHandler, CoTaskMemPWSTR};

pub const PRIMARY_SURFACE: &str = "surface-primary";
pub const CHILD_SURFACE_ONE: &str = "surface-child-1";
pub const CHILD_SURFACE_TWO: &str = "surface-child-2";

pub type SurfaceResult<T> = Result<T, Box<dyn Error>>;

#[derive(Debug, Clone, Copy)]
pub struct SurfaceBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub trait NativeWebSurfaceAdapter {
    fn set_bounds(&self, label: &str, bounds: SurfaceBounds) -> SurfaceResult<()>;
    fn set_visible(&self, label: &str, visible: bool) -> SurfaceResult<()>;
    fn focus(&self, label: &str) -> SurfaceResult<()>;
    fn navigate(&self, label: &str, url: Url) -> SurfaceResult<()>;
    fn evaluate(&self, label: &str, script: &str) -> SurfaceResult<String>;
}

#[derive(Clone)]
pub struct TauriChildWebviewAdapter {
    app: AppHandle,
    #[cfg(target_os = "windows")]
    window: Window,
    #[cfg(target_os = "windows")]
    profile_root: PathBuf,
}

impl TauriChildWebviewAdapter {
    pub fn new(app: AppHandle, window: Window, profile_root: PathBuf) -> Self {
        #[cfg(not(target_os = "windows"))]
        let _ = (&window, &profile_root);

        Self {
            app,
            #[cfg(target_os = "windows")]
            window,
            #[cfg(target_os = "windows")]
            profile_root,
        }
    }

    pub fn create_windows_probe_surfaces(&self) -> SurfaceResult<()> {
        #[cfg(target_os = "windows")]
        {
            for label in [PRIMARY_SURFACE, CHILD_SURFACE_ONE, CHILD_SURFACE_TWO] {
                self.create_windows_surface(label)?;
            }
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    fn create_windows_surface(&self, label: &'static str) -> SurfaceResult<()> {
        let path = format!("surface-probe.html?surface={label}");
        let builder = WebviewBuilder::new(label, WebviewUrl::App(path.into()))
            .data_directory(self.profile_root.clone())
            .enable_clipboard_access()
            .focused(false);

        self.window.add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(320.0, 240.0),
        )?;
        Ok(())
    }

    pub fn probe_layout(
        window_width: f64,
        window_height: f64,
    ) -> [(&'static str, SurfaceBounds); 3] {
        let sidebar = 208.0;
        let header = 68.0;
        let gutter = 12.0;
        let right_width = ((window_width - sidebar - gutter * 3.0) * 0.34).max(280.0);
        let primary_width = (window_width - sidebar - right_width - gutter * 3.0).max(360.0);
        let content_height = (window_height - header - gutter * 2.0).max(320.0);
        let child_height = ((content_height - gutter) / 2.0).max(150.0);

        [
            (
                PRIMARY_SURFACE,
                SurfaceBounds {
                    x: sidebar + gutter,
                    y: header + gutter,
                    width: primary_width,
                    height: content_height,
                },
            ),
            (
                CHILD_SURFACE_ONE,
                SurfaceBounds {
                    x: sidebar + gutter * 2.0 + primary_width,
                    y: header + gutter,
                    width: right_width,
                    height: child_height,
                },
            ),
            (
                CHILD_SURFACE_TWO,
                SurfaceBounds {
                    x: sidebar + gutter * 2.0 + primary_width,
                    y: header + gutter * 2.0 + child_height,
                    width: right_width,
                    height: child_height,
                },
            ),
        ]
    }

    pub fn apply_probe_layout(&self, window_width: f64, window_height: f64) -> SurfaceResult<()> {
        if !cfg!(target_os = "windows") {
            return Ok(());
        }

        for (label, bounds) in Self::probe_layout(window_width, window_height) {
            self.set_bounds(label, bounds)?;
        }
        Ok(())
    }

    pub fn webview(&self, label: &str) -> SurfaceResult<Webview> {
        self.app.get_webview(label).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("native web surface {label:?} is not attached"),
            )
            .into()
        })
    }

    #[cfg(target_os = "windows")]
    pub fn native_visibility(&self, label: &str) -> SurfaceResult<bool> {
        let webview = self.webview(label)?;
        let (sender, receiver) = mpsc::sync_channel(1);

        webview.with_webview(move |platform| {
            let controller = platform.controller();
            let result = unsafe {
                let mut visible = Default::default();
                controller
                    .IsVisible(&mut visible)
                    .map(|_| visible.as_bool())
                    .map_err(|error| error.to_string())
            };
            let _ = sender.send(result);
        })?;

        match receiver.recv_timeout(Duration::from_secs(5))? {
            Ok(visible) => Ok(visible),
            Err(error) => Err(io::Error::other(error).into()),
        }
    }

    #[cfg(not(target_os = "windows"))]
    pub fn native_visibility(&self, _label: &str) -> SurfaceResult<bool> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "native visibility introspection is only available for the Windows WebView2 acceptance",
        )
        .into())
    }

    #[cfg(target_os = "windows")]
    pub fn call_devtools_method(
        &self,
        label: &str,
        method: &str,
        parameters_json: &str,
    ) -> SurfaceResult<String> {
        let webview = self.webview(label)?;
        let method = method.to_owned();
        let parameters_json = parameters_json.to_owned();
        let (sender, receiver) = mpsc::sync_channel(1);

        webview.with_webview(move |platform| {
            let setup_sender = sender.clone();
            let result = (|| -> Result<(), String> {
                let controller = platform.controller();
                let core =
                    unsafe { controller.CoreWebView2() }.map_err(|error| error.to_string())?;
                let method = CoTaskMemPWSTR::from(method.as_str());
                let parameters = CoTaskMemPWSTR::from(parameters_json.as_str());
                let callback_sender = sender.clone();
                let callback = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                    move |status, payload| {
                        let result = status.map(|_| payload).map_err(|error| error.to_string());
                        let _ = callback_sender.send(result);
                        Ok(())
                    },
                ));

                unsafe {
                    core.CallDevToolsProtocolMethod(
                        *method.as_ref().as_pcwstr(),
                        *parameters.as_ref().as_pcwstr(),
                        &callback,
                    )
                }
                .map_err(|error| error.to_string())?;
                Ok(())
            })();

            if let Err(error) = result {
                let _ = setup_sender.send(Err(error));
            }
        })?;

        match receiver.recv_timeout(Duration::from_secs(5))? {
            Ok(payload) => Ok(payload),
            Err(error) => Err(io::Error::other(error).into()),
        }
    }

    #[cfg(not(target_os = "windows"))]
    pub fn call_devtools_method(
        &self,
        _label: &str,
        _method: &str,
        _parameters_json: &str,
    ) -> SurfaceResult<String> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "native DevTools acceptance is only available for Windows WebView2",
        )
        .into())
    }
}

impl NativeWebSurfaceAdapter for TauriChildWebviewAdapter {
    fn set_bounds(&self, label: &str, bounds: SurfaceBounds) -> SurfaceResult<()> {
        let webview = self.webview(label)?;
        webview.set_position(LogicalPosition::new(bounds.x, bounds.y))?;
        webview.set_size(LogicalSize::new(bounds.width, bounds.height))?;
        Ok(())
    }

    fn set_visible(&self, label: &str, visible: bool) -> SurfaceResult<()> {
        let webview = self.webview(label)?;
        if visible {
            webview.show()?;
        } else {
            webview.hide()?;
        }
        Ok(())
    }

    fn focus(&self, label: &str) -> SurfaceResult<()> {
        self.webview(label)?.set_focus()?;
        Ok(())
    }

    fn navigate(&self, label: &str, url: Url) -> SurfaceResult<()> {
        self.webview(label)?.navigate(url)?;
        Ok(())
    }

    fn evaluate(&self, label: &str, script: &str) -> SurfaceResult<String> {
        let webview = self.webview(label)?;
        let (sender, receiver) = mpsc::sync_channel(1);
        webview.eval_with_callback(script.to_owned(), move |value| {
            let _ = sender.send(value);
        })?;
        Ok(receiver.recv_timeout(Duration::from_secs(5))?)
    }
}
