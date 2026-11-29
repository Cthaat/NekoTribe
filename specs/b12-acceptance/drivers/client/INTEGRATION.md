# B1.2 客户端设备驱动

由契约作者把 client_ui.py、ui_surface.py、ui_wire.py、ui_ws_gate.py 放入同一交接目录。在统一 driver 的 mode.web、mode.flutter 和 client.{web,flutter}-{nuxt,go,rust} 分支，把总入口原始 stdin 交给 python3 client_ui.py，原样透传 stdout 和退出码。直接用作可执行 adapter 时保留 client_ui.py 的 Git 可执行位。HTTP、broker、policy、interop 由各自驱动接管。

总入口限定为冻结版 run-b12.py。client_ui.py 从请求的 checkouts 的父目录推导本轮输出目录，在其中的 client-ui-evidence 下按项创建独立 JSON。stdout 单行含 id、run、status、observed、evidence，退出码依次为 PASS 0、FAIL 1、BLOCKED 2。观测包括已完成操作、实际与预期六数、GET/应答配对、WS 连接代次和时间，失败与阻塞同样留证。设备上 UI 仅从可见 DOM 或 Android 无障碍树读取。日志只保留固定类别、数字及脱敏的流 ID。

## 独立服务器提供的输入

1. 每一构建模式和后端提供独占的、可交互的现有设备会话。Web 用已启用真实前后台切换的 W3C 浏览器。Flutter 用 Android UiAutomator2 原生上下文，英文、大屏或足够高的模拟器以便同屏读取 6 行。登录使用隔离账号 A、B，环境变量 B12_LOGIN_A、B12_PASSWORD_A 和 B 的对应项由服务器注入。页面源和 WebDriver 请求体须留在私有环境。
2. B12_UI_CONFIG 指向绝对路径的设备配置。profile.example.json 给出两个启用 Go 的租约和 W3C 定位器语法。集成时为需要的各组提供独立的 client/mode/backend 键。modeBackend 选择模式轮的目标。sessionUrl 是服务端已创建的完整 /session/<id>，wireDir 是本会话独占的本地目录；与传输进程共享文件系统。应用与设备绑定、构建产物和部署 SHA 由服务器在发放租约时核实。buildReceipt 是发放端写出的 JSON：

   ~~~json
   {"client":"web","mode":"enabled","head":"<client commit>","tree":"<client tree>","run":"<out.name>","backendHeads":{"go":"<Go deployment commit>","rust":"<Rust deployment commit>"}}
   ~~~

   每次按传入 heads/trees 核对，草稿候选变化不需要改源码。记录该文件的 SHA-256。要启用 TTL 时序对账，先核实设备、代理与数据库时钟同步，再设置 synchronizedDeviceClock 为 true。保留测试服务器本身的授时和产物证明。
3. 独占 mitmdump 观察通道须能看到该设备测试应用的 HTTP、WS 与响应体。使用已有设备代理配置、隔离 CA 和私有命名空间。wireDir/origins.json 配置实际可见的源与 broker 路径。例如：

   ~~~json
   {"origins":{"https://go.ui.test":"go","https://go-socket.ui.test":"go","https://rust.ui.test":"rust","https://rust-socket.ui.test":"rust"},"wsPaths":["/_ws"]}
   ~~~

   由服务器的现有代理启动配置加载 ui_wire.py，设置进程环境 B12_UI_WIRE_DIR=wireDir。传输原点以 mitmproxy 可见的 HTTP(S) scheme、主机和端口精确匹配。确认普通通知列表 200 及设备订阅的 connected 帧均可见。Flutter 若绕过系统代理，应在隔离网络内提供该设备的透明捕获或独占反向代理。启用证书验证的设备要信任该测试环境的证书。共用 origin 的不同后端需要可区分的专用地址，避免把一条设备流归到错误目标。
4. 重连轮使用设备专属 WS 上游中继。ui_ws_gate.py 是标准库 TCP 字节转发，适用于 WS/WSS。配置专用 WS 地址，使设备流量依次经过采集代理、中继和实际 WS 服务。HTTP 使用独立通道。中继的 --wire-dir 与设备相同，--listen 为隔离监听端口，--upstream、--port 为实际 WS 服务；--bind 默认回环。WSS 保留上游证书名与 SNI。中继只关闭本设备的这条 WS 链路。仅断网标记而没有实测 close / 新连接不能作为重连证据。
5. 由现有后端准备器在进入 reconnect 时播种 given.displayed，fixtureCommand 可配置为现有准备器的 argv 数组，例如 ["/private/b12/fixture-action"]。驱动在确实断开 WS 后，将原总入口请求加 fixtureAction="commit-while-offline" 发往其 stdin。准备器实际提交 given.currentAuthority 后输出含原 run 和 action 的 JSON 并返回 0，缺能力返回非零。UI 对账使用随后设备收到的真实 GET 结果。可选的 reset-switch-<journey>、arm-destination-<journey> 分别用于独立重置和准备目的状态，journey 逐段用连字符连接，如 A@Go1-B@Go1。后端权限、数据库播种、Broker 写入由后端准备器持有。

## 普通界面动作

profile.example.json 的账号、选择器和设备包名由服务器按测试构建的英文页面与屏幕布局绑定。每个动作是一列 W3C 的 click、clickIfVisible、visible 或 typeEnv 步骤。typeEnv 只引用私有环境变量名。遗漏动作或凭据会报 BLOCKED。默认 loginA、loginB 使用 Web 的 autocomplete 和 Flutter 登录页的两个输入框。默认 openPanel 在 Flutter 点击 Unread summary，在 Web 的普通通知页直接观察内联面板。

- prepareSignedOut 通过正常退出、返回登录页，使每项从未登录开始。示例仅包含已在登录页时的最后一个可见性检查；连续复用会话时为该设备补上幂等退出步骤。
- identityA、identityB 要检查当前登录者专属的可见标记。notifications 打开该账号自己的正常通知页，需触发 /api/v2/notifications。Web 观察 /user/<id>/notifications 的收件箱。Flutter 打开 Alerts 再点摘要。panelReady 选择在加载和成功状态均存在的面板标题或收件箱外壳。
- 切换轮从 fixture 的 A@Go1 开始，依次支持普通换号、同号跨后端和往返。switch-A@Go1-to-B@Go1 等按实际菜单、退出、登录和端点设置页面填 UI 操作。非 Go 初始目标使用 switch-A-to-B。ensurePanel 在切换后回到对应账号的收件箱或打开新的摘要 sheet，不能触发额外手动刷新。Flutter 现有 EndpointScreen 可应用隔离的 API/WS 地址，须在同一运行实例操作。仅有构建时地址、现场没有同实例端点选择器的 Web 租约将后端切换标为 BLOCKED，保留同后端换号的已有观察。

## 代码覆盖与边界

| 组 | 现场操作与判定 |
|---|---|
| mode.default | 正常登录并打开通知，确认普通列表 200 与 WS 已连通。检查摘要入口或内联六数缺席。实际前后台切换、断开并重连后，继续观察一整个 TTL，摘要 GET 总数必须为 0。 |
| mode.enabled | 从正常登录打开同一通知入口，按字段名称逐一对齐六个可见计数与同设备 HTTP 200 响应。缺行、重复行和非整数均无法通过。 |
| lifecycle-reads | 登录、真实前台返回、前台五秒到期三个触发逐个对账 GET 数、收到的六数与当前页面。Web 记录 visibilitychange，Android 校验后台和前台 app state；前台时序受 WS 变化或时钟不同步干扰时报 BLOCKED。 |
| reconnect | 先匹配原六数。切断 WS、等待观察到关闭、完成离线写入、恢复 WS，核对新的连接 ID、零提示、一次 GET 和向量最终六数。若恢复跨过原 TTL，保留观察并报 BLOCKED。 |
| late-backend-response | 在可用的普通账号/端点切换路径阻住目的 HTTP 应答，观测目的账号标记和旧摘要清空，释放后对齐六数。记录换号、跨后端和往返。旧 callback 的精确毫秒调度、关闭 socket 的迟到回调及旧 503 仍需独立客户端屏障，故整项保持 BLOCKED。 |
| 其他 client 混合项 | inflight-hints、revoked-retry、moderator-revoked、invite-expiry、delivery-isolation 交给含相应受控屏障的组合驱动。若总路由直接送入本切片，返回带原因的 BLOCKED。 |

本交付仅包含代码及集成约定。server 真实运行后，按 evidence 路径取逐项回执。障碍发生在项内时，保留此前已完成的步骤。UiAutomator2 所用接口见 [Appium 官方说明](https://appium.github.io/appium-uiautomator2-driver/latest/reference/execute-methods/)。
