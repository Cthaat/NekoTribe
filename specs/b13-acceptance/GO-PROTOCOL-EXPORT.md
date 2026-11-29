# Go B1.3 两项公开向量导出

候选为 #181 3943a7afd988137b05864e67eaf2a461b7bd133f。权威为 #169 R3 4968b38d58bf231b8fe93e31eb4c2f7385b97d87。两件代码文件放在同一目录，由统一批次针对干净且固定的 Go 工作树执行。需要已有 Go 1.26.9、Git、Python 3.10+，以及 GO 模块缓存；默认离线验证。

    python3 /path/to/export_go_multipart.py \
      --go-tree /path/to/pinned/go \
      --authority /path/to/pinned/authority \
      --out /path/to/fresh/go-multipart-public.json

执行命令前核对包内两个源文件摘要、候选完整 SHA 和冻结输入文件摘要。输出路径须为 Go 工作树之外的新文件。Go 启用 -mod=readonly、CGO_ENABLED=0、GOPROXY=off。命令在临时目录生成 Go overlay，复用 TestMultipartSigningFixture，并执行 TestMultipartPublicVectorExport。未修改工作树源码。

- sigv4 使用冻结的公开合成输入和固定凭据 fixture。三个 URL 直接取 signedPart 的返回，三个摘要在 signCanonical 计算处采样。基线、长度 +1、分片号 +1 分别记录。导出代码不生成预期摘要或签名。
- cross-stack-object-keys 的 5 轴分别调用候选 initMultipart 和发布流程。测试覆盖层只固定 UUID；Oracle 夹具固定媒体 ID 并记录真实传给仓库的会话。候选的对象请求发往内存 RoundTripper，它观察初始暂存地址并提供合成 PNG。候选 verifiedSource、publishVerified 决定实际 MIME、黑图派生与私有范围行为。原件和派生取实际 PUT 路径，private_derivatives 取观测列表。月、文件名、租约 epoch 和等价 endpoint alias 各独立改变。签名测试和对象访问均使用公开合成输入，传输层不连实际存储。

输出 JSON 是 site.multipartProtocol.offline.go 预期的整个对象，包含 sigv4 与 cross-stack-object-keys 两个 key。固定统一批次私有配置时，只将此对象放入该位置，保留其他栈和 HTTP 场景配置。两个条目均带完整 head、authority、observationReceipt、output，键导出另带冻结 fixture.given。本导出不创建或更改矩阵行，最终比较与回执仍由 multipart_protocol.py 处理。observationReceipt 标识导出器和测试源的合并摘要，管理员还需保留命令成功退出及产物摘要。

本次核对包括 Python 静态编译、冻结输入 SHA-256、覆盖层唯一锚点和对构造后的 Go 包运行 go vet。实际导出、比较以及测试执行由原统一批次安排。
