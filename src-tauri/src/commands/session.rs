//! 会话命令：连接、测试、输入、尺寸、断开。

use std::io::Read;
use std::process::{Child, Stdio};
use std::time::{Duration, Instant};

use tauri::State;

use crate::commands::host::{load_passphrase, load_password};
use crate::commands::AppState;
use crate::error::{AppError, AppResult};
use crate::ssh::auth::{load_private_key, Credential};
use crate::ssh::client;
use crate::storage::secrets::SecretStore;
use crate::types::{AuthType, ConnectRequest, SessionInfo, TestResult};

/// 解析认证凭据。
///
/// 密码与私钥口令的来源优先级：
/// 1. 本次请求里显式传入的值；
/// 2. 凭据库中为该 `host_id` 保存的值（复用已保存主机时走这条路径）。
///
/// 这样前端在任何情况下都拿不到明文秘密。
fn resolve_credential(request: &ConnectRequest, store: &SecretStore) -> AppResult<Credential> {
    match request.auth_type {
        AuthType::Password => {
            let password = match request.password.as_ref().filter(|p| !p.is_empty()) {
                Some(p) => Some(p.clone()),
                None => match request.host_id.as_ref() {
                    Some(id) => load_password(store, id)?,
                    None => None,
                },
            };
            match password {
                Some(p) => Ok(Credential::Password(p)),
                None => Err(AppError::AuthFailed(
                    "未提供密码，且本机没有保存该主机的密码".into(),
                )),
            }
        }
        AuthType::PrivateKey => {
            let path = request
                .private_key_path
                .as_ref()
                .filter(|p| !p.is_empty())
                .ok_or_else(|| AppError::InvalidInput("未提供私钥路径".into()))?;

            let passphrase = match request.passphrase.as_ref().filter(|p| !p.is_empty()) {
                Some(p) => Some(p.clone()),
                None => match request.host_id.as_ref() {
                    Some(id) => load_passphrase(store, id)?,
                    None => None,
                },
            };

            let key = load_private_key(path, passphrase.as_deref())?;
            Ok(Credential::PrivateKey { key })
        }
    }
}

/// 建立连接。
#[tauri::command]
pub async fn session_connect(
    state: State<'_, AppState>,
    window: tauri::Window,
    request: ConnectRequest,
) -> AppResult<SessionInfo> {
    let host = request.host.trim().to_string();
    if host.is_empty() {
        return Err(AppError::InvalidInput("主机地址不能为空".into()));
    }
    let username = request.username.trim().to_string();
    if username.is_empty() {
        return Err(AppError::InvalidInput("用户名不能为空".into()));
    }
    let port = request.port.unwrap_or(22);
    if port == 0 {
        return Err(AppError::InvalidInput("端口不能为 0".into()));
    }

    let credential = resolve_credential(&request, &state.secrets)?;
    let label = request
        .label
        .as_ref()
        .filter(|l| !l.trim().is_empty())
        .cloned()
        .unwrap_or_else(|| format!("{username}@{host}"));

    // 主机 id **提前**定下来：session 内部的「连接配置身份」和返回给前端的
    // 用的是同一个值。
    //
    // 前端要靠这个 id 从加密凭据库里取回密码 —— 少了它，断线之后就再也
    // 连不上了（缺陷 #43）。原来这个 id 是「保存主机时」才生成的，前端
    // 压根拿不到：手动新建的主机，密码进了凭据库，却没人知道它的 id。
    let host_id = resolve_host_id(&request);

    let session = client::connect(
        &state.app,
        client::ConnectParams {
            host: &host,
            port,
            username: &username,
            credential: &credential,
            label: label.clone(),
            auth_type: request.auth_type,
            // 这个会话归**发起连接的这扇窗**所有 —— 终端数据只发给它。
            window_label: window.label().to_string(),
            host_id: host_id.clone(),
        },
    )
    .await?;

    let info = session.info.clone();
    state.sessions.insert(&info.session_id, session);

    // 保存主机与秘密（秘密进凭据库，hosts.json 不含明文）。
    if request.save.unwrap_or(false) {
        let host_id = host_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::now_v7().to_string());

        let saved = crate::storage::hosts::SavedHost {
            id: host_id.clone(),
            label: label.clone(),
            group: request.group.clone().filter(|g| !g.trim().is_empty()),
            host: host.clone(),
            port,
            username: username.clone(),
            auth_type: request.auth_type,
            private_key_path: request.private_key_path.clone().filter(|p| !p.is_empty()),
            has_password: matches!(&credential, Credential::Password(_)),
            has_passphrase: request.passphrase.is_some(),
        };
        state.hosts.upsert(&saved)?;

        // 把本次使用的密码写进凭据库，供下次复用。
        if let Credential::Password(pw) = &credential {
            let _ = state
                .secrets
                .set(&crate::storage::secrets::password_account(&host_id), pw);
        }
        if let Some(pp) = request.passphrase.as_ref().filter(|p| !p.is_empty()) {
            let _ = state
                .secrets
                .set(&crate::storage::secrets::passphrase_account(&host_id), pp);
        }
    }

    Ok(info)
}

/// 决定这次连接用的主机 id（也就是「连接配置」的身份）。
///
/// - **要保存主机**：请求里带了 id 就用它（覆盖已有主机），没带就现生成一个。
/// - **不保存**：只有请求里带了才用。
///
/// 提前定下来的原因：前端要靠它从加密凭据库里取回密码，断线之后才连得上。
/// 晚一点定下来，前端就永远拿不到 —— 手动新建的主机尤其明显（密码存进了
/// 凭据库，却没人知道它存在哪把钥匙下）。
fn resolve_host_id(request: &ConnectRequest) -> Option<String> {
    let requested = request
        .host_id
        .as_ref()
        .filter(|id| !id.trim().is_empty())
        .cloned();
    if request.save.unwrap_or(false) {
        Some(requested.unwrap_or_else(|| uuid::Uuid::now_v7().to_string()))
    } else {
        requested
    }
}

/// 连通性测试：完成握手与认证后立即断开，不打开 shell。
#[tauri::command]
pub async fn session_test(
    state: State<'_, AppState>,
    window: tauri::Window,
    request: ConnectRequest,
) -> AppResult<TestResult> {
    let started = Instant::now();

    let credential = match resolve_credential(&request, &state.secrets) {
        Ok(c) => c,
        Err(e) => {
            return Ok(TestResult {
                ok: false,
                latency_ms: None,
                error: Some(e.payload()),
            })
        }
    };

    let host = request.host.trim().to_string();
    let username = request.username.trim().to_string();
    let port = request.port.unwrap_or(22);
    let label = format!("{username}@{host}");

    match client::connect(
        &state.app,
        client::ConnectParams {
            host: &host,
            port,
            username: &username,
            credential: &credential,
            label,
            auth_type: request.auth_type,
            // 测试用的会话不会注册进注册表，归属给谁无所谓 —— 但也得有个标签。
            window_label: window.label().to_string(),
            host_id: None,
        },
    )
    .await
    {
        Ok(session) => {
            let latency = started.elapsed().as_millis() as u64;
            session.shutdown().await;
            Ok(TestResult {
                ok: true,
                latency_ms: Some(latency),
                error: None,
            })
        }
        Err(e) => Ok(TestResult {
            ok: false,
            latency_ms: None,
            error: Some(e.payload()),
        }),
    }
}

/// 写入终端输入。
#[tauri::command]
pub async fn session_write(
    state: State<'_, AppState>,
    session_id: String,
    data: String,
) -> AppResult<()> {
    let session = state
        .sessions
        .get(&session_id)
        .ok_or_else(|| AppError::SessionGone("会话不存在或已关闭".into()))?;
    session.write(data.as_bytes()).await
}

/// 调整终端尺寸。
#[tauri::command]
pub async fn session_resize(
    state: State<'_, AppState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> AppResult<()> {
    let session = state
        .sessions
        .get(&session_id)
        .ok_or_else(|| AppError::SessionGone("会话不存在或已关闭".into()))?;
    session.resize(cols, rows).await
}

/// 前端挂载终端后调用，补发缓存的输出。
#[tauri::command]
pub async fn session_attach(state: State<'_, AppState>, session_id: String) -> AppResult<()> {
    let session = state
        .sessions
        .get(&session_id)
        .ok_or_else(|| AppError::SessionGone("会话不存在或已关闭".into()))?;
    session.attach(&state.app).await;
    Ok(())
}

/// 克隆会话：以现有连接为模板建立一个新会话。
///
/// 凭据在 Rust 侧复用，前端永远拿不到明文密码。
#[tauri::command]
pub async fn session_clone(
    state: State<'_, AppState>,
    session_id: String,
    label: Option<String>,
) -> AppResult<SessionInfo> {
    let source = state
        .sessions
        .get(&session_id)
        .ok_or_else(|| AppError::SessionGone("会话不存在或已关闭".into()))?;

    let session = client::clone_session(&state.app, &source, label.as_deref()).await?;
    let info = session.info.clone();
    state.sessions.insert(&info.session_id, session);
    Ok(info)
}

/// 断开连接并释放资源。
///
/// 这是缺陷 #2 / #9 的修复点：关闭标签页会真正断开 SSH 连接，
/// 而不是只把界面元素移除。
#[tauri::command]
pub async fn session_disconnect(state: State<'_, AppState>, session_id: String) -> AppResult<()> {
    if let Some(session) = state.sessions.remove(&session_id) {
        session.shutdown().await;
    }
    Ok(())
}

/// 一个候选终端程序。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminalCandidate {
    /// 程序名（不带路径 —— 靠 PATH 找）。
    pub program: &'static str,
    /// 启动参数。
    pub args: &'static [&'static str],
    /// 是「启动器」还是「终端本体」。
    ///
    /// - **启动器**：拉起终端后**立刻退出**，退出码代表有没有拉起来
    ///   （macOS 的 `open -a Terminal`、Windows 的 `wt.exe`）；
    /// - **终端本体**：一直活到用户关窗口（Windows 的 `cmd.exe`、
    ///   Linux 的那几款终端模拟器）。
    ///
    /// 两者要的判定方式完全不同：启动器看退出码，终端本体只看 spawn 成不成功。
    pub launcher: bool,
}

/// macOS 的候选：`open` 拉起系统自带的 Terminal.app。
const MACOS_CANDIDATES: &[TerminalCandidate] = &[TerminalCandidate {
    program: "open",
    args: &["-a", "Terminal"],
    launcher: true,
}];

/// Windows 的候选：Windows Terminal 优先，没有就退回 cmd。
const WINDOWS_CANDIDATES: &[TerminalCandidate] = &[
    TerminalCandidate {
        program: "wt.exe",
        args: &[],
        launcher: true,
    },
    TerminalCandidate {
        program: "cmd.exe",
        args: &[],
        launcher: false,
    },
];

/// Linux 的候选：按常见的终端模拟器顺序试。
const LINUX_CANDIDATES: &[TerminalCandidate] = &[
    TerminalCandidate {
        program: "x-terminal-emulator",
        args: &[],
        launcher: false,
    },
    TerminalCandidate {
        program: "gnome-terminal",
        args: &[],
        launcher: false,
    },
    TerminalCandidate {
        program: "konsole",
        args: &[],
        launcher: false,
    },
    TerminalCandidate {
        program: "xfce4-terminal",
        args: &[],
        launcher: false,
    },
];

/// 本平台依次尝试的终端程序。
///
/// 拆成纯函数是为了能测 —— 真去 spawn 一个终端窗口不适合放进单元测试。
///
/// 三个清单拆成常量，是为了**任何平台**上都能测全 —— CI 往往只跑一个平台，
/// 写成 `cfg!` 分支的话，别的平台的清单就没人验了。
pub fn terminal_candidates() -> Vec<TerminalCandidate> {
    if cfg!(target_os = "macos") {
        MACOS_CANDIDATES.to_vec()
    } else if cfg!(target_os = "windows") {
        WINDOWS_CANDIDATES.to_vec()
    } else {
        LINUX_CANDIDATES.to_vec()
    }
}

/// 启动器最多等多久。
///
/// 启动器（`open` / `wt.exe`）正常是毫秒级退出 —— 三秒还没走，就当它出问题了。
const LAUNCHER_TIMEOUT: Duration = Duration::from_secs(3);

/// 一个 stdio 句柄怎么处理。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StdioMode {
    /// 不配 —— 交给操作系统的默认行为。
    Unconfigured,
    /// 接到空设备（Windows 的 NUL / Unix 的 /dev/null）。
    Null,
    /// 收进管道 —— 父进程读。
    Piped,
}

/// 三个 stdio 句柄分别怎么处理。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StdioPlan {
    stdin: StdioMode,
    stdout: StdioMode,
    stderr: StdioMode,
}

impl StdioMode {
    /// 按模式造句柄 —— `Unconfigured` **不造**（那就是「不配」的意思）。
    ///
    /// **约定**：句柄只经这里造，别处别造、也别手写。
    /// 这条约定由测试 `不配就是不造句柄` 守着 —— 它断言 `Unconfigured`
    /// 造不出句柄。（是约定，不是类型上的强制：谁在别处手写一句
    /// `cmd.stdout(Stdio::null())`，这条断言是拦不住的。）
    fn to_stdio(self) -> Option<Stdio> {
        match self {
            StdioMode::Unconfigured => None,
            StdioMode::Null => Some(Stdio::null()),
            StdioMode::Piped => Some(Stdio::piped()),
        }
    }
}

impl StdioPlan {
    const fn all(mode: StdioMode) -> Self {
        Self {
            stdin: mode,
            stdout: mode,
            stderr: mode,
        }
    }

    const fn unconfigured() -> Self {
        Self::all(StdioMode::Unconfigured)
    }
}

/// 这个候选的 stdio 该怎么接。
///
/// `target_os` 传进来是为了能测 —— CI 上跑的是 Linux，但 Windows 的终端本体
/// 有特殊要求，不能等到上 Windows 才验得到。
fn stdio_plan(launcher: bool, target_os: &str) -> StdioPlan {
    if launcher {
        // 启动器：stdio 不继承 SSH7 自己的流 —— SSH7 由 Finder 启动时
        // stderr 直接丢弃，继承过去等于什么都没留下。stderr 收进管道，
        // 失败原因靠它带回来。
        StdioPlan {
            stdin: StdioMode::Null,
            stdout: StdioMode::Null,
            stderr: StdioMode::Piped,
        }
    } else if target_os == "windows" {
        // Windows 的终端本体（cmd.exe）：**一个句柄都不配**。
        //
        // Rust 的 std 只在三个句柄**全**是 NULL 时才不置
        // `STARTF_USESTDHANDLES`（「If at least one of stdin, stdout or stderr
        // are set ... then set the `hStd` fields in `STARTUPINFO`」，
        // 见 std 的 `sys/pal/windows/process.rs`），子进程才会拿到
        // **新控制台**的 CONIN$/CONOUT$（可交互）。
        //
        // 配了任何一个都不行 —— 连 `Stdio::null()` 也不行：它开的是
        // Windows 的 NUL 空设备，一个有效且可继承的**非 NULL** 句柄。
        // 置了之后 Rust 就会改用我们给的句柄，cmd.exe 的输入被接到 NUL 上：
        // 窗口闪一下就没，而且完全不报错（终端本体的语义是 spawn 成功即算成功）。
        StdioPlan::unconfigured()
    } else {
        // Linux 那几款终端模拟器都是 GUI 程序，不需要 stdin —— 置空，
        // 免得它们跟 SSH7 抢流。
        StdioPlan::all(StdioMode::Null)
    }
}

/// 按候选类型接好 stdio 与平台参数，然后拉起进程。
fn spawn_terminal(
    cmd: &mut std::process::Command,
    launcher: bool,
) -> std::io::Result<std::process::Child> {
    configure_stdio(cmd, launcher, std::env::consts::OS);
    configure_platform(cmd, launcher);
    cmd.spawn()
}

/// 按计划把 stdio 接到命令上，返回**实际施加**的处理。
///
/// `Command` 没有反查 stdio 的公开 API —— 用例只能靠这个返回值来钉住
/// 「策略落到进程上」这一步。所以返回值是「实际做了什么」，不是「打算做什么」。
///
/// `target_os` 由调用方传进来（生产上是本机 OS），这样 Windows 那条分支
/// 在 Linux CI 上也能被跑到、被验到。
fn configure_stdio(cmd: &mut std::process::Command, launcher: bool, target_os: &str) -> StdioPlan {
    let plan = stdio_plan(launcher, target_os);

    // 逐个句柄接上 —— 接了哪个、接成什么样，都由接它的那个函数如实报回来。
    StdioPlan {
        stdin: set_stdin(cmd, plan.stdin),
        stdout: set_stdout(cmd, plan.stdout),
        stderr: set_stderr(cmd, plan.stderr),
    }
}

/// 接 stdin，返回接成的样子。
///
/// **约定**：句柄只经 `StdioMode::to_stdio()` 造，这里不手写。
/// 返回值报的是「打算接什么」—— 它与「实际装了什么」之间没有观测关系
/// （`Stdio` 不可反查），所以别把它当成「实物已验证」的凭据：
/// `Unconfigured` 的那条由 `不配就是不造句柄` 断言守着，
/// 「置空不是管道」由 `置空造出来的不是管道` 断言守着。
fn set_stdin(cmd: &mut std::process::Command, mode: StdioMode) -> StdioMode {
    match mode.to_stdio() {
        None => StdioMode::Unconfigured,
        Some(handle) => {
            cmd.stdin(handle);
            mode
        }
    }
}

/// 接 stdout，返回接成的样子。
///
/// 约定同上：句柄只经 `to_stdio()` 造。
fn set_stdout(cmd: &mut std::process::Command, mode: StdioMode) -> StdioMode {
    match mode.to_stdio() {
        None => StdioMode::Unconfigured,
        Some(handle) => {
            cmd.stdout(handle);
            mode
        }
    }
}

/// 接 stderr，返回接成的样子。
///
/// 约定同上：句柄只经 `to_stdio()` 造。
fn set_stderr(cmd: &mut std::process::Command, mode: StdioMode) -> StdioMode {
    match mode.to_stdio() {
        None => StdioMode::Unconfigured,
        Some(handle) => {
            cmd.stderr(handle);
            mode
        }
    }
}

/// 平台特有的拉起参数。
///
/// Windows 上 GUI 程序直接 spawn 控制台程序默认**不弹窗**，终端本体要
/// `CREATE_NEW_CONSOLE` 才有窗口。启动器（`wt.exe`）本身就是 GUI 程序，
/// 给它新控制台反而会闪一个黑框 —— 所以只有终端本体要这个标志。
#[cfg(target_os = "windows")]
fn configure_platform(cmd: &mut std::process::Command, launcher: bool) {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    if !launcher {
        cmd.creation_flags(CREATE_NEW_CONSOLE);
    }
}

#[cfg(not(target_os = "windows"))]
fn configure_platform(_cmd: &mut std::process::Command, _launcher: bool) {}

/// 等启动器退出，返回（退出码，stderr 文本）。
///
/// 退出码 `None` = 超时（已经把它杀了）或被信号打断 —— 两种都算失败。
fn wait_for_launcher(child: &mut Child, timeout: Duration) -> (Option<i32>, String) {
    // stderr 单独一个线程读：管道写满了，子进程会卡在写上不动。
    let (tx, rx) = std::sync::mpsc::channel();
    if let Some(mut pipe) = child.stderr.take() {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = pipe.read_to_string(&mut buf);
            let _ = tx.send(buf);
        });
    } else {
        drop(tx);
    }

    let deadline = Instant::now() + timeout;
    let mut note = String::new();
    let exit_code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    // 启动器赖着不走 —— 杀了它，别在后台留个野进程。
                    let _ = child.kill();
                    let _ = child.wait();
                    note = format!("启动器 {} 秒内没有退出", timeout.as_secs());
                    break None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                note = format!("等待启动器退出失败：{e}");
                break None;
            }
        }
    };

    // 子进程已经退出，管道应该也关了 —— 但不敢无限等（万一是孙进程还攥着）。
    let mut stderr_text = rx.recv_timeout(Duration::from_secs(1)).unwrap_or_default();
    if !note.is_empty() {
        stderr_text = if stderr_text.trim().is_empty() {
            note
        } else {
            format!("{note}；{stderr_text}")
        };
    }
    (exit_code, stderr_text)
}

/// 判定启动器的退出结果。
///
/// 抽成纯函数是为了能测 —— 真去 spawn 一个 `open` / `wt.exe` 不适合放进单元测试。
///
/// `Err` 里的话是给用户看的失败原因（最终进 `detail`）。
fn judge_launcher(program: &str, exit_code: Option<i32>, stderr: &str) -> Result<(), String> {
    let stderr = stderr.trim();
    match exit_code {
        Some(0) => Ok(()),
        Some(code) => {
            if stderr.is_empty() {
                Err(format!("{program} 退出码 {code}"))
            } else {
                Err(format!("{program} 退出码 {code}：{stderr}"))
            }
        }
        None => {
            if stderr.is_empty() {
                Err(format!("{program} 没有正常退出"))
            } else {
                Err(format!("{program} 没有正常退出：{stderr}"))
            }
        }
    }
}

/// 把各候选的失败原因合成一条 detail。
///
/// **每一个**原因都要带上 —— 只留最后一个的话，用户看到的会误导他
/// （他不知道还有别的原因，也就没法自己判断该装什么）。
fn join_failures(failures: &[String]) -> String {
    if failures.is_empty() {
        "系统里没有找到可用的终端程序".into()
    } else {
        failures.join("；")
    }
}

/// 拉起一个候选终端程序。
///
/// - **启动器**：等它退出（带超时），退出码非 0 就算失败。
/// - **终端本体**：spawn 成功就算成功 —— 它会一直活到用户关窗口。
fn launch_candidate(candidate: &TerminalCandidate) -> Result<(), String> {
    let mut cmd = std::process::Command::new(candidate.program);
    cmd.args(candidate.args);

    let mut child = match spawn_terminal(&mut cmd, candidate.launcher) {
        Ok(child) => child,
        Err(e) => return Err(format!("{}: {e}", candidate.program)),
    };

    if !candidate.launcher {
        // 终端本体会一直活着 —— 不能在这儿等它退出（更不能等用户关窗口）。
        // 交给后台线程回收，免得留下僵尸进程。
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        return Ok(());
    }

    let (exit_code, stderr_text) = wait_for_launcher(&mut child, LAUNCHER_TIMEOUT);
    judge_launcher(candidate.program, exit_code, &stderr_text)
}

/// 依次试候选终端程序，第一个成功就返回。
///
/// 候选由参数传进来 —— 这样测试能注入自己的候选，把整条链路跑一遍
/// （真去开终端窗口不适合放进单元测试）。
///
/// 任何一个候选失败都**继续试下一个** —— 目标是「能开一个就行」，
/// 不是「第一个必须成」。
fn launch_first_available(candidates: &[TerminalCandidate]) -> AppResult<()> {
    let mut failures: Vec<String> = Vec::new();

    for candidate in candidates {
        match launch_candidate(candidate) {
            Ok(()) => return Ok(()),
            Err(reason) => failures.push(reason),
        }
    }

    Err(AppError::LaunchFailed(join_failures(&failures)))
}

/// 用本平台的候选清单拉起终端。
fn launch_local_terminal() -> AppResult<()> {
    launch_first_available(&terminal_candidates())
}

/// 拉起本机的终端程序。
///
/// 用系统自带的那一个 —— 用户要的是「在 SSH7 旁边开一个命令行窗口」，
/// 不是在 SSH7 里跑本机命令。
///
/// **不引 shell 插件**：Rust 侧自己 spawn 进程不需要任何权限声明，
/// 也就不会给这个应用开出一个「前端能执行任意命令」的口子。
#[tauri::command]
pub async fn open_local_terminal() -> AppResult<()> {
    // 拉起进程、还要等启动器退出（最多 3 秒）是阻塞操作 ——
    // 丢到阻塞线程池，别占着异步运行时的工作线程。
    tokio::task::spawn_blocking(launch_local_terminal)
        .await
        .map_err(|e| AppError::LaunchFailed(format!("拉起本机终端的任务异常退出：{e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(save: bool, host_id: Option<&str>) -> ConnectRequest {
        ConnectRequest {
            label: None,
            group: None,
            host: "10.0.0.1".into(),
            port: Some(22),
            username: "root".into(),
            auth_type: AuthType::Password,
            password: None,
            private_key_path: None,
            passphrase: None,
            save: Some(save),
            host_id: host_id.map(str::to_string),
        }
    }

    /// 缺陷 #43 的回归测试：保存主机时即便请求里没带 id，也必须有一个 ——
    /// 前端要靠它从加密凭据库里取回密码。
    #[test]
    fn saving_without_host_id_generates_one() {
        let id = resolve_host_id(&request(true, None)).expect("保存主机时必须有 id");
        assert!(!id.trim().is_empty());
    }

    /// 保存时带了 id 就用它 —— 那是「覆盖已有主机」。
    #[test]
    fn saving_with_host_id_keeps_it() {
        assert_eq!(
            resolve_host_id(&request(true, Some("h1"))).as_deref(),
            Some("h1")
        );
    }

    /// 不保存主机时，没带 id 就没有 id —— 不凭空造一个。
    #[test]
    fn not_saving_without_host_id_has_none() {
        assert!(resolve_host_id(&request(false, None)).is_none());
    }

    /// 不保存主机但带了 id（比如复用已有主机的凭据）→ 照用。
    #[test]
    fn not_saving_with_host_id_keeps_it() {
        assert_eq!(
            resolve_host_id(&request(false, Some("h1"))).as_deref(),
            Some("h1")
        );
    }

    /// 空字符串不算 id —— 不能拿它当钥匙。
    #[test]
    fn blank_host_id_is_ignored() {
        assert!(resolve_host_id(&request(false, Some("   "))).is_none());
        let generated = resolve_host_id(&request(true, Some("  "))).expect("保存时要生成一个");
        assert!(!generated.trim().is_empty());
    }
}

#[cfg(test)]
mod local_terminal_tests {
    use super::*;

    /// 施加 stdio 并把**实际结果**拿回来。
    ///
    /// 每个用例都用新的 `Command` —— 同一个命令上重复配置会互相污染
    /// （上一个用例配过的句柄还在）。
    fn applied_stdio(launcher: bool, target_os: &str) -> StdioPlan {
        let mut cmd = std::process::Command::new("echo");
        configure_stdio(&mut cmd, launcher, target_os)
    }

    /// 候选清单不能空 —— 否则一上来就报错，用户什么都看不到。
    #[test]
    fn 候选列表不为空() {
        assert!(!terminal_candidates().is_empty());
    }

    /// 首选是本平台最常用的那个。
    #[test]
    fn 首选是本平台最常用的那个() {
        let candidates = terminal_candidates();
        let first = candidates.first().expect("候选不能为空");
        if cfg!(target_os = "macos") {
            assert_eq!(first.program, "open");
            assert_eq!(first.args, ["-a", "Terminal"]);
        } else if cfg!(target_os = "windows") {
            assert_eq!(first.program, "wt.exe");
            // 没有 Windows Terminal 时要能退回 cmd。
            assert!(candidates.iter().any(|c| c.program == "cmd.exe"));
        } else {
            assert_eq!(first.program, "x-terminal-emulator");
        }
    }

    /// **启动器与终端本体的区分必须是对的** —— 判错类型的代价很直接：
    /// 把终端本体当启动器，它退出前我们就在等它（它不会退出）；
    /// 把启动器当终端本体，它非零退出我们却当成功（用户看不到任何提示）。
    ///
    /// 断言写在三个常量上，所以**任何平台**都能验到全部分支 ——
    /// CI 往往只跑一个平台，靠 `cfg!` 分支的话另外两个平台就没人验了。
    #[test]
    fn 启动器与终端本体的区分是对的() {
        // macOS：`open` 拉起 Terminal.app 后立刻退出 —— 启动器。
        assert_eq!(MACOS_CANDIDATES.len(), 1);
        assert_eq!(MACOS_CANDIDATES[0].program, "open");
        assert!(
            MACOS_CANDIDATES[0].launcher,
            "macOS 的 open 是启动器 —— 它的退出码代表有没有拉起来"
        );

        // Windows：wt.exe 是启动器，cmd.exe 是终端本体。
        let windows = |name: &str| {
            WINDOWS_CANDIDATES
                .iter()
                .find(|c| c.program == name)
                .unwrap_or_else(|| panic!("Windows 的候选里要有 {name}"))
        };
        assert!(windows("wt.exe").launcher, "Windows Terminal 是启动器");
        assert!(
            !windows("cmd.exe").launcher,
            "cmd.exe 是终端本体 —— 它会一直活到用户关窗口"
        );

        // Linux：这几款都是终端本体（x-terminal-emulator 往往只是个转发脚本）。
        assert!(LINUX_CANDIDATES.iter().all(|c| !c.launcher));
        for name in [
            "x-terminal-emulator",
            "gnome-terminal",
            "konsole",
            "xfce4-terminal",
        ] {
            let c = LINUX_CANDIDATES
                .iter()
                .find(|c| c.program == name)
                .unwrap_or_else(|| panic!("Linux 的候选里要有 {name}"));
            assert!(!c.launcher, "{name} 是终端本体");
        }
    }

    /// **非零退出码 = 拉起失败** —— 这是最该被当成失败的一类。
    ///
    /// macOS 上 `open -a Terminal` 找不到 Terminal.app 时就是这个样子：
    /// 退出码非 0，stderr 写着「Unable to find application named 'Terminal'」。
    /// 以前只看「spawn 成功没有」，这种失败会被当成成功 —— 用户既看不到窗口，
    /// 也看不到「没能打开本机终端」。
    #[test]
    fn 非零退出码算失败() {
        // 退出码 0 —— 拉起来了。
        assert!(
            judge_launcher("open", Some(0), "").is_ok(),
            "退出码 0 算成功"
        );

        // 退出码非 0 —— 失败，而且要把原始错误文本带出来。
        let reason = judge_launcher(
            "open",
            Some(1),
            "Unable to find application named 'Terminal'",
        )
        .expect_err("退出码非 0 必须是失败");
        assert!(
            reason.contains("Unable to find application named 'Terminal'"),
            "失败原因里要带上原始错误文本：{reason}"
        );

        // 拿不到退出码（超时 / 被信号打断）—— 同样算失败。
        assert!(
            judge_launcher("open", None, "").is_err(),
            "拿不到退出码也算失败"
        );
    }

    /// **失败原因要累加** —— 只留最后一个的话，用户看到的会误导他：
    /// 他不知道还有别的原因，也就没法自己判断该装什么。
    #[test]
    fn 失败原因会累加() {
        let joined = join_failures(&[
            "open: 退出码 1".to_string(),
            "wt.exe: No such file or directory".to_string(),
        ]);
        assert!(
            joined.contains("open: 退出码 1"),
            "第一个候选的原因要留着：{joined}"
        );
        assert!(
            joined.contains("wt.exe: No such file or directory"),
            "第二个候选的原因也要留着：{joined}"
        );

        // 一个候选都没试（正常不会发生）也得有话说，不能是空字符串。
        assert!(!join_failures(&[]).is_empty());
    }

    /// 失败提示说的是人话。
    #[test]
    fn 失败提示说的是人话() {
        let e = AppError::LaunchFailed("wt.exe: not found".into());
        assert_eq!(e.to_string(), "没能打开本机终端");
        assert!(e.hint().is_some(), "失败时要给出下一步怎么办");
        // 原始错误文本进 detail，不进 message。
        assert_eq!(e.detail().as_deref(), Some("wt.exe: not found"));
    }

    /// **Windows 的终端本体一个 stdio 句柄都不能配**（落地这一步也得钉住）。
    ///
    /// Rust 的 std 只在三个句柄**全**是 NULL 时才不置 `STARTF_USESTDHANDLES`
    /// （「If at least one of stdin, stdout or stderr are set ... then set the
    /// `hStd` fields in `STARTUPINFO`」），子进程才会拿到新控制台的
    /// CONIN$/CONOUT$（可交互）。而 `Stdio::null()` 开的是 Windows 的 NUL
    /// 空设备 —— 一个有效且可继承的**非 NULL** 句柄，配了就会让 Rust 改用
    /// 我们给的句柄：cmd.exe 的输入被接到 NUL 上，窗口闪一下就没，
    /// 而且完全不报错。
    ///
    /// CI 上跑的是 Linux，验不到 Windows —— 所以平台是**参数**，
    /// 让 Windows 的行为在**任何**平台上都能验。
    ///
    /// 断言的是 `configure_stdio` **实际施加**的结果，不是「打算怎么做」——
    /// 上一轮只断言了后者，于是把落地那一步改坏（改成三个都 null）时，
    /// 所有用例照样全绿。
    #[test]
    fn windows的终端本体不配任何stdio句柄() {
        let applied = applied_stdio(false, "windows");
        assert_eq!(
            applied.stdin,
            StdioMode::Unconfigured,
            "Windows 终端本体的 stdin 必须不配（不是 null，是不配）"
        );
        assert_eq!(
            applied.stdout,
            StdioMode::Unconfigured,
            "Windows 终端本体的 stdout 必须不配"
        );
        assert_eq!(
            applied.stderr,
            StdioMode::Unconfigured,
            "Windows 终端本体的 stderr 必须不配"
        );
    }

    /// Linux 的终端本体：三个句柄都置空（GUI 模拟器不需要 stdin）。
    #[test]
    fn linux的终端本体三个句柄都置空() {
        let applied = applied_stdio(false, "linux");
        assert_eq!(applied.stdin, StdioMode::Null);
        assert_eq!(applied.stdout, StdioMode::Null);
        assert_eq!(applied.stderr, StdioMode::Null);
    }

    /// macOS 的终端本体：与 Linux 一样，三个都置空。
    #[test]
    fn macos的终端本体三个句柄都置空() {
        let applied = applied_stdio(false, "macos");
        assert_eq!(applied.stdin, StdioMode::Null);
        assert_eq!(applied.stdout, StdioMode::Null);
        assert_eq!(applied.stderr, StdioMode::Null);
    }

    /// 启动器：stdin/stdout 置空，stderr 收进管道（失败原因靠它带回来）。
    #[test]
    fn 启动器的stderr收进管道其余置空() {
        for os in ["windows", "linux", "macos"] {
            let applied = applied_stdio(true, os);
            assert_eq!(applied.stdin, StdioMode::Null, "{os} 的启动器 stdin 要置空");
            assert_eq!(
                applied.stdout,
                StdioMode::Null,
                "{os} 的启动器 stdout 要置空"
            );
            assert_eq!(
                applied.stderr,
                StdioMode::Piped,
                "{os} 的启动器 stderr 要收进管道"
            );
        }
    }

    /// **「不配」就是不造句柄** —— 这条必须钉住。
    ///
    /// 若 `Unconfigured` 被改成造一个句柄（哪怕是空设备），Windows 的终端本体
    /// 就会真的被配上句柄 → Rust 置 `STARTF_USESTDHANDLES` → cmd.exe 的输入
    /// 接到 NUL → 窗口闪一下就没，而且完全不报错。
    #[test]
    fn 不配就是不造句柄() {
        assert!(
            StdioMode::Unconfigured.to_stdio().is_none(),
            "Unconfigured 不能造出句柄 —— 造了就等于配上了"
        );
    }

    /// **置空 ≠ 接管道** —— 造出来的句柄得是对的那个。
    ///
    /// `std::process::Stdio` 是公开结构体、没有公开变体可比对，
    /// 所以这里用**可观察的后果**来钉：管道的话 `child.stdout` 是 `Some`，
    /// 置空的话是 `None`。
    #[cfg(unix)]
    #[test]
    fn 置空造出来的不是管道() {
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args(["-c", "exit 0"]);
        // Linux 的终端本体：三个句柄都置空。
        let applied = configure_stdio(&mut cmd, false, "linux");
        assert_eq!(applied.stdout, StdioMode::Null);

        let mut child = cmd.spawn().expect("子进程应该起得来");
        assert!(
            child.stdout.is_none(),
            "置空的 stdout 不该是管道 —— 是管道就说明 Null 模式造错了句柄"
        );
        let _ = child.wait();
    }

    /// **管道就得是管道** —— 反过来也钉一遍。
    #[cfg(unix)]
    #[test]
    fn 管道模式造出来的就是管道() {
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args(["-c", "exit 0"]);
        // 启动器：stderr 收进管道。
        let applied = configure_stdio(&mut cmd, true, "linux");
        assert_eq!(applied.stderr, StdioMode::Piped);

        let mut child = cmd.spawn().expect("子进程应该起得来");
        assert!(
            child.stderr.is_some(),
            "Piped 模式的 stderr 必须是管道 —— 不是就说明 Piped 模式造错了句柄"
        );
        let _ = child.wait();
    }

    /// **Linux 上端到端分得清「置空」与「不配」**。
    ///
    /// 子进程自报它的 stdout 指向哪儿（`/proc/self/fd/3`，fd 3 是
    /// `exec 3>&1` 复制出来的原 stdout）：
    /// - 置空 → `/dev/null`；
    /// - 不配（继承）→ 父进程 stdout 的那个 fd。
    ///
    /// 这条在 Windows 上尤其要紧 —— 终端本体的三个句柄必须**都不配**，
    /// cmd.exe 才有新控制台的 CONIN$/CONOUT$。这里在 Linux 上用等价的
    /// 方式把它验出来。macOS 没有 /proc，做不了，所以这条只在 Linux 上跑。
    #[cfg(target_os = "linux")]
    #[test]
    fn linux上置空与不配分得清() {
        // 父进程自己的 stdout —— 「不配」时子进程应该报出同一个。
        let parent_stdout = std::fs::read_link("/proc/self/fd/1").expect("读不到自己的 stdout");

        // 置空 → /dev/null
        assert_eq!(
            probe_stdout_fd(false, "linux"),
            std::path::PathBuf::from("/dev/null"),
            "置空的 stdout 应当指向 /dev/null"
        );

        // 不配（Windows 的终端本体走的就是「不配」）→ 继承父进程的 stdout
        assert_eq!(
            probe_stdout_fd(false, "windows"),
            parent_stdout,
            "不配的 stdout 应当继承父进程的"
        );
    }

    /// 让子进程自报它的 stdout 指向哪儿。
    ///
    /// 结果写进临时文件 —— stdout 本身是被测对象，不能用它回传。
    #[cfg(target_os = "linux")]
    fn probe_stdout_fd(launcher: bool, target_os: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "ssh7-stdio-probe-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        // `exec 3>&1` 把原 stdout 复制到 fd 3 —— 之后无论 stdout 是什么，
        // 都能从 fd 3 看出它指向哪儿；报告本身写进文件。
        let script = format!("exec 3>&1; readlink /proc/self/fd/3 > '{}'", path.display());

        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.arg("-c").arg(&script);
        configure_stdio(&mut cmd, launcher, target_os);

        let status = cmd.status().expect("探针子进程应该起得来");
        assert!(status.success(), "探针子进程应该正常退出");

        let reported = std::fs::read_to_string(&path).expect("读不到探针结果");
        let _ = std::fs::remove_file(&path);
        std::path::PathBuf::from(reported.trim())
    }

    /// **启动器的 stderr 真的收进了管道** —— 返回值只是旁证，
    /// 这里真跑一个子进程，看它的 stderr 去哪了。
    ///
    /// `Child::stderr` 只有在 stderr 是管道时才是 `Some` —— 被置空的话
    /// 这里根本拿不到句柄，子进程写的话也就读不到了。
    #[cfg(unix)]
    #[test]
    fn 启动器的stderr真的收进了管道() {
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args(["-c", "echo '管道测试' >&2"]);
        configure_stdio(&mut cmd, true, "linux");

        let mut child = cmd.spawn().expect("子进程应该起得来");
        let mut stderr = child
            .stderr
            .take()
            .expect("stderr 应该是管道 —— 被置空的话这里就没有句柄了");
        let mut text = String::new();
        stderr.read_to_string(&mut text).expect("应该读得到");
        let _ = child.wait();

        assert!(
            text.contains("管道测试"),
            "子进程写进 stderr 的话应该在管道里读得到：{text:?}"
        );
    }

    /// **接线层**：启动器候选真的跑起来、非零退出 → 必须判失败。
    ///
    /// 纯函数测过了，但「候选 → spawn → 等退出 → 判定」这条链路也得有人验 ——
    /// 把 `launch_candidate` 改回「spawn 成功就 `Ok(())`」，这个用例会变红。
    #[cfg(unix)]
    #[test]
    fn 启动器退出码非零算失败() {
        let candidate = TerminalCandidate {
            program: "/bin/sh",
            args: &["-c", "exit 3"],
            launcher: true,
        };
        let reason = launch_candidate(&candidate).expect_err("启动器非零退出必须判失败");
        assert!(reason.contains('3'), "失败原因要带上退出码：{reason}");
    }

    /// **接线层**：终端本体的语义是「spawn 成功即算成功」—— 不看退出码。
    ///
    /// 与上一条互为对照：同样的命令，只因为候选类型不同，判定就不同。
    #[cfg(unix)]
    #[test]
    fn 终端本体不因退出码判失败() {
        let candidate = TerminalCandidate {
            program: "/bin/sh",
            args: &["-c", "exit 3"],
            launcher: false,
        };
        assert!(
            launch_candidate(&candidate).is_ok(),
            "终端本体的语义是 spawn 成功即算成功 —— 不看退出码"
        );
    }

    /// **接线层**：终端本体会一直活到用户关窗口，不能等它退出。
    #[cfg(unix)]
    #[test]
    fn 终端本体不等退出码() {
        let candidate = TerminalCandidate {
            program: "/bin/sh",
            args: &["-c", "sleep 2"],
            launcher: false,
        };
        let started = Instant::now();
        assert!(launch_candidate(&candidate).is_ok());
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(1),
            "终端本体会一直活着，不能等它退出（等了 {elapsed:?}）"
        );
    }

    /// **接线层**：失败的候选要跳过、继续试下一个；全失败时每个原因都要带上。
    #[cfg(unix)]
    #[test]
    fn 候选链会跳过失败的继续试下一个() {
        let failing = TerminalCandidate {
            program: "/bin/sh",
            args: &["-c", "exit 3"],
            launcher: true,
        };
        let also_failing = TerminalCandidate {
            program: "/bin/sh",
            args: &["-c", "exit 4"],
            launcher: true,
        };
        let working = TerminalCandidate {
            program: "/bin/sh",
            args: &["-c", "exit 0"],
            launcher: true,
        };

        // 前面失败、后面成功 → 整体成功。
        assert!(
            launch_first_available(&[failing, also_failing, working]).is_ok(),
            "失败的候选要跳过，继续试下一个"
        );

        // 全失败 → 两个原因都要在 detail 里。
        let err = launch_first_available(&[failing, also_failing]).expect_err("全都失败必须报错");
        let detail = err.detail().unwrap_or_default();
        assert!(
            detail.contains('3') && detail.contains('4'),
            "两个失败原因都要带上：{detail}"
        );
    }
}
