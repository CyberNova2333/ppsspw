# 运行时节拍、音频泵与浏览器稳定性边界

网页端把原生的文件读取、音频播放与 WebGL 渲染放进单页进程与多个 pthread 之间，任何阻塞主线程或打破时钟节拍的配置都会立刻表现为爆音、掉速或启动卡死。这一模块集中管理构建内存参数、帧节拍默认配置、AudioWorklet 泵、OPFS 所有权接管以及性能诊断边界。

## 网页帧节拍与核心构建默认值

`deps/ppsspp-wasm/CMakeLists.txt` 固定了面向浏览器多线程运行的一组基础约束：初始内存 `512 MiB`（`WASM_INITIAL_MEMORY=536870912`）、上限 `4 GiB`（`WASM_MAXIMUM_MEMORY=4294967296`）、`2` 个计算线程（`WASM_COMPUTE_THREADS=2`）、`WASM_PTHREAD_POOL_SIZE=auto`，并启用 `WASM_MALLOC=mimalloc` 与 `USE_NO_MMAP=ON`（`MemArena` 不在浏览器依赖原生 `mmap`）。同时 `WASM_ENABLE_LTO` 默认保持 `OFF`，因为历史实测 ThinLTO 与浏览器端 WebGL 多线程着色器初始化冲突，容易在游戏进场前卡死。

前端启动核心前，会在用户配置之前写入一组网页基线配置（`WEB_NATIVE_TIMING_CONFIG` 与 `WEB_STABILITY_CONFIG`），然后再把用户在设置面板勾选的 `1x`–`3x` 渲染倍率（`InternalResolution`）叠加生效：

```js
// wasm-page/public/ppsspp-runtime.js
const WEB_NATIVE_TIMING_CONFIG = [
  ["General", "ForceLagSync2", "True"],
  ["Graphics", "DisplayRefreshRate", "60"],
  ["Graphics", "FrameSkip", "0"],
  ["Graphics", "VerticalSync", "True"],
  ["Sound", "AudioBufferSize", "1024"],
  ["Sound", "FillAudioGaps", "True"],
];
```

- **正常与调试边界**：
  - **生产基线**：主循环使用浏览器 `requestAnimationFrame` 节拍（`WASM_MAIN_LOOP_FPS` 目标 60 Hz，避免固定 16 ms 定时器与 RAF 错拍导致的启动期掉帧和卡死），并且禁止开启编译期分析开关 `WASM_FRAME_TIMING` 与 `WASM_IR_BLOCK_PROFILE`。
  - **诊断拒绝门禁**：`scripts/ci/prepare-deploy.mjs` 在发布前会校验静态产物与构建配置；若发现诊断开关未关闭且未显式传入 `--allow-diagnostics`，发布准备直接报错终止，防止高开销探针进入生产站点。

## AudioWorklet 音频泵与时钟门控

浏览器主线程和音频线程之间的桥接由 `wasm-page/public/ppsspp-runtime.js` 维护。在支持 `crossOriginIsolated` 与 `SharedArrayBuffer` 的环境中，音频经 `16384` 帧共享环形缓冲区进入 `AudioWorklet`（`SP-shim`，工作线程仅通过原子游标交互、不在音频线程派发未监听的状态消息），由 `setInterval(pump, 8)` 每 `8 ms` 检查一次时钟游标与缓冲区水位，只有当待消费音频不足 `>=70 ms` 前瞻窗口时才继续推入采样；当缓冲区因主线程停顿出现欠载（underrun）时，自适应补偿按当次欠载突发量快速拉高预缓冲上限（最高额外 `180 ms`），并在 8 秒无欠载后逐步回落，桌面无欠载场景保持原 `70 ms` 低延迟。若运行环境退化或关闭 Worklet 路径，运行时自动降级到 `32768` 帧 `ScriptProcessor`（`createScriptProcessor(2048, 0, 2)`）路径以保底出声。

## OPFS 接管、离主线程分阶段提交、ZSTD 分块解压与性能采样边界

持久存档同步与即时存档读写最容易在高频阶段制造主线程停顿与 GC 尖峰。为此网页端采用三条减少拷贝与主线程阻塞的设计：在 `MEMFS` 与站点 `OPFS`（`ppsspp-web/persist`）启动恢复时启用 `canOwn` 缓冲区所有权移交与文件句柄复用；同步写盘时，在支持 `createSyncAccessHandle()` 与 `FileSystemFileHandle.move()` 的浏览器中将事务写入迁至独立工作线程 `wasm-page/public/save-worker.js`，零拷贝转移内存缓冲写入 `player/import-stage`，以单次重命名 `pending.tmp → pending.json` 确立提交点后再 O(1) 移入正式目录（跳过占旧路径 73%–79% 耗时的整份旧档拷贝，并在同事务内复用目录句柄缓存），不支持该能力的环境自动回退到 `player/import-undo` 旧副本回滚；即时存档读入则在底层改为 1 MiB 块的流式 ZSTD 解压（见 `wasm-page/tests/state-zstd-input.cpp` 与 `UPSTREAM.md`），防止大体积存档一次申请过多线性内存。

性能分析由 `wasm-page/public/performance.js` 协同完成：核心在仿真帧边界发出只读原子快照，网页端按真实时间归一化计算主机帧率、仿真速度、启动阶段耗时、ISO 读取延迟与音频欠载次数，并支持导出有界采样 JSON（自动剥离游戏名称、原始网址与完整运行日志）。对于《战神》等高负载 3D 游戏或重编译阶段瓶颈，仓库提供了独立离线与无头采样脚本 `scripts/profile-browser.mjs`、`scripts/profile-frame-timing.mjs`、`scripts/profile-ir-blocks.mjs` 与 `scripts/compare-browser-performance.mjs`；需明确区分桌面浏览器与 Android 模拟环境采样结果（例如历史上 Android 模拟环境缺少 3D 物体渲染，相关数据仅作异常排查记录，不计入有效性能基线）。

## 如何判断插帧与超分是否改善了游玩画面

FrameFlow 默认从游戏 canvas 取帧，在独立的增强 canvas 显示结果，先尝试 WebGL2；该后端初始化失败后，自动路径再尝试按渲染器厂商信息匹配的 WebGPU 适配器。仅开 GameSR 时可在满足负载和上下文条件后启用 `pixel-pack` 读回缩小后的像素；这条路径也不等于增强后端与游戏默认共享同一 FBO。同上下文共享方案保留为独立实验。

在同一张地图读取同一个槽，固定转向和移动动作，分别打开 GameFI、GameSR 和两者。记录核心翻帧数与经过的墙钟时间，再对照增强画布的输出。原生画布直接显示时可用核心 FPS 作为基线。启用增强后，`PpssppFrameFlow.getStats()` 的 `totalPresented` 统计提交的原帧与中间帧，`totalMid` 统计其中的中间帧，`totalDropped` 统计清理的待呈现队列项，也包括单开 GameSR 时因 GPU 忙而跳过的输入。对同一测量窗口取计数差值，可以判断新增中间帧是否增加了总输出。同步检查 `thermalBypass` 是否触发负载保护。

仅开超分时，`totalSources` 包含 GPU 忙时错过的输入。对照 `totalPresented`，就能发现核心持续翻帧而增强画布只偶尔更新的情况。WebGL2 的栅栏耗时包含排队和等到下一次查询的时间。定位瓶颈时，分别测量 `pushFrame` 取帧、`upscale` 提交指令、等待对应阶段完成的墙钟耗时，再单独测量正常播放节奏。

在独立 WebGL2 画布上单开 GameSR 时，可用 `srCapturePath` 核对实际取帧方式。默认从游戏画布直接上传。若源像素数至少是超分输入的两倍、连续两次上传各用时至少 8 毫秒，且两次上传之间错过了游戏帧，播放器会尝试 `pixel-pack`。它在游戏上下文内先按输入尺寸缩小并翻转行序，只传递缩小后的 RGBA 像素，并恢复临时绑定。源上下文不兼容时沿用直接上传。

源画布可同时有两次读回。播放器先检查较新读回的栅栏。若两帧都已完成，只取走新帧；若仅旧帧就绪，先用旧帧。两个缓冲都在工作时跳过新来的游戏帧。像素共用一份 CPU 数组，写入增强上下文的交替输入纹理。读回前会核对默认帧缓冲的读取目标；游戏调用 `readBuffer` 后，下次取帧会重新查询。只分配到一个缓冲的设备仍可取帧。

增强上下文最多允许两帧同时绘制。有增强绘制在途、下一张输入也已上传时，后来的像素暂留在源读回缓冲中。已上传的输入先绘制，下一次取像素时再从就绪的读回中选最新一帧。前一帧仍在绘制时，调度器为下一次提交预留 12 至约 16.7 毫秒的最小间隔。等待超时、页面隐藏或源尺寸变化时会丢弃过期输入。游戏帧间的额外就绪检查每次取帧最多十次。

测量这条路径时，分别记录安排缩小与读取、取走像素并上传的主线程用时，再记录从捕获游戏帧到提交超分输入的墙钟间隔。定位排队时，可以对同一帧分别观察源画布的读回栅栏和上一帧增强的绘制栅栏。两者可能同时未就绪，应把重叠时间只计一次。栅栏时间还包含浏览器再次执行查询前的间隔。继续跟踪这帧自己的增强绘制栅栏，可以核实等待是否移到了输入提交之后。超过 120 毫秒仍未开始取走的帧会被丢弃，页面隐藏时也会作废待处理帧。

要区分源画布读回与增强绘制的影响，可在验收副本中固定双缓冲读回路径，每轮重读同一存档，交错测量仅取走像素、上传并显示原像素、上传后执行完整超分三种情况。让独立的 GPU 负载按墙钟提交，同时记录实际提交的批数。按 `srGuardWindow.endedAt` 对齐读回与绘制栅栏的 P95，以及两个缓冲占满时跳过的游戏帧数。在跳帧当下查询每个栅栏，才能区分读取仍在进行与读取完成但缓冲尚未回收。最后用正式脚本另测自动选路与过载回退。

要测省掉跨画布读回的收益，可以生成独立的同上下文验收页。原型复用核心最终显示时的颜色纹理与投影，先比较原图，再启用超分。两步都应核对同帧像素、核心翻帧、增强提交和整帧延迟。微任务路径需要查询并恢复游戏状态，包括统一缓冲区绑定点 0 的范围。另一个实验在核心交换缓冲之前同步接入。用同一份带回调的核心分别运行微任务、换帧点查询状态、换帧点显式交接三种模式，才能区分触发时机与省去查询各自的影响。显式交接应有实际的核心回调、增强提交和零次逐帧状态查询。绘制栅栏最后一次未就绪与首次完成的时间可以区分 GPU 在途等待与观察延迟。当两个增强提交都在途时，核心仍会刷新游戏画布，重复显示上一张增强纹理的次数应与新完成的增强帧分开统计。可用上一张参考增强图核对重复显示的完整画面，再在同一轮读档内轮换着色器重画、帧缓冲复制和省略重画，测量它们对新帧吞吐的影响。[同上下文原型与复验步骤](../../scripts/experiments/gamesr-shared-context/README.md)

GameSR Lite 的两个残差块各有两层卷积。在专用卷积着色器可用、加法两端形状一致且中间结果只使用一次时，WebGL2 会在后一层卷积中完成残差相加，少写回和读出两张特征图。增强画布与输出像素尺寸相同时，最后一层直接按显示行序重建到画布。需要输出纹理的调用方仍可使用 `upscale`。[WebGL2 超分绘制](../../wasm-page/public/frameflow/webgl2-backend.js)

GameSR 在前台连续两个约 700 毫秒的窗口里，若增强提交少于游戏帧的 75%，或仿真时钟推进低于实时的 75%，会停止增强并恢复游戏画布。仅向屏幕绘制的游戏按核心翻帧计数，重复的宿主刷新不会提高目标帧率。回退后 `srBypassed` 为真，`srActive` 为假，`totalPresented` 停止增长。串联时 GameFI 一并暂停。重新选择超分档位或关闭后再开启可重试。核对游戏内的小地图或文字时，要把网页叠加的触屏手柄排除在画质比较之外。[增强画布与呈现统计](../../wasm-page/public/frameflow-bridge.js)

在独立的 2× 核心实验页，自动模式先用 640 像素宽的输入。连续三个窗口的增强提交比例低于 80%，或达到原有的两个慢窗口条件时，降到 512 并重新累计回退窗口。切档期间保留上一张有效纹理；每轮最多降档一次。比较固定宽度与自动模式时，用相邻两档增强帧的实际完成时间核对切档间隔，用同一轮的压力记录验证降档后是否连续增强了 30 秒。严重过载对照模式会检查最近两个相邻窗口。已有 640 增强画面完成、每窗至少 12 个游戏帧且增强提交都不足 40% 时，可在原保护触发时直接回到原画面。`directFallback` 记录用于该决策的两个窗口。[自动降档实验与复验步骤](../../scripts/experiments/gamesr-shared-context/README.md)

压力在 640 的窗口中途升高时，可用实验模式 `autowidth-severe-trial512` 检查降档是否足以维持增强。前一窗增强提交比例在 40%（含）到 75%（不含）之间、后一窗低于 40% 时，先尝试 512。如果紧接着的首个 512 窗口也低于 40%，且至少两张本窗新提交的 512 增强帧已完成，就进入短时复核。三窗都要求至少 12 个游戏帧，且降档前须已有 640 增强帧完成。

首个 512 窗口的平均值可能掩盖窗末刚开始的恢复。复核在下一窗经过至少 200 毫秒且累计至少 6 个游戏帧时进行。若新增强提交已覆盖至少一半游戏帧，或至少两张新提交的增强帧各自在两个游戏帧的平均用时内完成，就继续按原规则观察 512。两项都未达到才提前回到原画面。`trial512.confirm` 保留这段实测计数，`trial512Fallback` 给出提前回退的时刻。验收时应把持续重压与临近窗末撤压分开比较。[实验观测与回退判定](../../scripts/experiments/gamesr-shared-context/qa-observe.js)

测量 640 降到 512 的首帧时，实验模式 `tracefirst512` 为同一张真实绘制标出前序 GPU 队列、输入缩放和附加压力推理的结束位置。多个栅栏在同轮就绪时，可用独立的 `drainfirst512` 同步读回轮次核对。`queue512` 可在预计降档的窗口末段少排一张 640。`queue512-late` 将预留时段限制在窗口最后两个平均游戏帧内。判断可见停顿时，在独立轮次启用 `frameid`。实验页在增强纹理上写入编号，重复画同一张时沿用原号。用合成录像中末张 640 与首张 512 各自首次出现的时间算停顿，再核对加压到首张 512 的时间。[首帧复验方式](../../scripts/experiments/gamesr-shared-context/README.md)

实验模式还可在预留的队列位置提前计算一张 512。用 `preparations[]` 核对输入来自哪一帧、是否采用。按在途 640 完成信号启动的实验还可用 `gate.queued640` 找到对应绘制，核对被替换的输入是否已发送超分命令。采用后 `draw[].source` 仍指向原游戏画面。用它到录像首次显示该帧的时间衡量帧龄。把帧龄和切换停顿一起比较，可以发现提前上屏是否伴随输入变旧。[提前计算的验证方法](../../scripts/experiments/gamesr-shared-context/README.md)

要看 640 的最后一段高分辨率重建能给 512 留出多久，读取同一条 `draw[]` 记录的 `beforeReconstruction.ready` 和最终 `ready`。实验页可只观察标记，也可用它启动提前计算。这两个时间都来自非阻塞轮询。判断是否早了一个显示周期，还需检查轮询误差和有帧号的切档录像。[重建进度与上屏对照](../../scripts/experiments/gamesr-shared-context/README.md#640-最后一次重建前能提前多久)

要把旧 640 的等待分到具体阶段，可在独立实验轮次读取 `draw[].queue640`。它分别记录当前输入前的排队、输入缩放、额外压力推理、最后一次真实推理的低分辨率部分。用带帧号的另一轮比较 200 毫秒预留和 `queue512-earlyone`，核对末张 640 停留、首张 512 上屏和窗口内实际提交张数。[640 排队与计算的分段测量](../../scripts/experiments/gamesr-shared-context/README.md#拆分一张-640-的排队与计算时间)

短时重压消退时，一个 700 毫秒窗口可能仍记录着前半段积累的慢帧。实验页可在预计降档时复核最近两张新 640 的输入时刻和 GPU 完成时间，证据及时才保留 640。用 `recovery640[].pair` 看当时已知的两帧，用 `fresh` 和 `kept` 区分观测到恢复与实际保留。旧队列清空后，若未提交足够的新画面，仍按原保护降档。若刚保住 640 又因输出慢降到 512，实验模式 `queue512-recover640-confirm` 可以沿用 512 的短窗复核。通过 `trial512.retained640At` 能查到触发这次复核的 640 恢复时刻。[短时压力过后的 640 复核方法](../../scripts/experiments/gamesr-shared-context/README.md#短时压力过后能否保持-640)

512 的短窗复核使用整段提交覆盖率或段内两张快速完成帧，不要求它们是决定时最新的两张队尾帧。判断策略是否值得采用，仍需独立核对再次重压到原画实际出现的时间。2026-12-04 的 116 次有效模拟器读档中，12 组短重压对照有 5 次凭证据保住 640，但最终候选的截图与录像配对都记录到额外回退延迟，因此仍保留 200 毫秒预留基线。截图上下界与校时录像分别统计，且回原画的图层边界须单独核对，不能沿用先前降到 512 的匹配结果。[策略对照结果与验证边界](../../scripts/experiments/gamesr-shared-context/README.md#短时压力过后能否保持-640)

再次重压后的延迟主要出现在保留 640 后重新降到 512：首个完整低宽窗口和后续短复核合计约 900 毫秒。实验后缀 `queue512-recover640-confirm-rawtrial` 把首次显示原画与永久停用增强分开：先保留核心当前原画，旧队列排空后以单在途、慢时退避的隐藏 512 探测判断恢复；最多 1500 毫秒、6 次探测，只有最近两张新输入及时完成且核心时钟健康才恢复 512。隐藏帧不计增强上屏，恢复后重置保护窗口。仍须实测原画期间的停顿，因为离屏探测也占用同一 GPU 队列。[临时原画与恢复探测](../../scripts/experiments/gamesr-shared-context/README.md#再次重压时先显示原画并探测恢复)

本轮 19 次读档中，四组复压的首次可见原画相对旧恢复候选中位提前 890.0 毫秒，相对 200 毫秒基线提前 291.4 毫秒；有一组与基线处于校时误差内。三次晚撤压均实际恢复 512；640 与恢复后的 512 各连续观察 30 秒，可见不同画面分别为 29.93 与 29.53 FPS。隐藏探测共 22 张，没有作为可见增强帧统计；20 个相关显示边界独立图层匹配通过。探测期间最大图层呈现间隔仍有 133.9 毫秒，因此新模式保持独立候选。

为减少定时器观察完成后再等一个游戏回调的机会，独立候选增加 `rawtrial-nativepoll`：仅在当前恢复实例拥有单张隐藏 512 探测时，于原生交接开头做一次零超时查询，再用新的时间与核心时钟执行原恢复规则。25 个集成场景覆盖所有权、单次释放、错误、截止、输入与时钟约束；该方法不减少探测的 GPU 工作量，实际收益须另以可见画面配对验证。[原生交接观察方法](../../scripts/experiments/gamesr-shared-context/README.md#在原生交接时观察隐藏探测)

原生交接观察的后续验收登记 14 轮、7 组配对，其中 5 组两臂实际进入目标恢复路径；7272 条提交记录均完成分析。候选 36 次查询仅一次提前命中，且命中的是 125.08 ms 的慢探测；记录区间合计 1.180 ms、中位 0.020 ms、最大 0.180 ms。5 组首次可见恢复差值从提前 390.3 ms 到延后 265.8 ms，两个没有命中的场景也显著提前，不能将中位提前 93.8 ms 归因于查询。44 张隐藏探测均未上屏，25 个相关边界匹配；两臂恢复后 30 秒分别为 29.90／29.83 可见 FPS，4 次跨阶段触控均保持。整批恢复机会开放阶段仍有 132.5 ms 图层间隔，因此只保留实验后缀，未改默认策略。未匹配的启动边界与长测画面在原始验收记录中保留。

要追查一次回退，可以读取 `PpssppFrameFlow.getStats().srGuardWindow`。最近一个完整窗口会保留到切换超分档位，首次窗口完成前为 `null`。比较 `outputs` 与 `frames` 可核对增强提交比例，比较 `emulatedMs` 与 `elapsedMs` 可核对仿真速度，时钟采样缺失时前者为 `null`。`outputSlow` 和 `clockSlow` 分别记录两项判断。`fullReadQueueSkips`、`replacedInputs` 是窗口内的帧数，`pendingReads`、`inputReady`、`drawFences` 是窗口结束时的队列快照。按 `endedAt` 区分连续读到的窗口。

## 小地图正常、三维景物缺失时如何复验

PSP 允许用负的视口深度缩放来反转远近顺序。旧核心会把这组数值直接交给 WebGL，近端值大于远端值时，浏览器返回 `INVALID_OPERATION`。在已复现的地图中，小地图仍会转动，但围栏、路障和地面标记消失。网页核心在 `GPU_GLES::CheckGPUFeatures()` 启用 `GPU_USE_ACCURATE_DEPTH`，通过投影保留缩放方向，交给 `depthRange` 的则是 PSP 的裁剪范围。[核心实现](../../deps/ppsspp-wasm/GPU/GLES/GPU_GLES.cpp) · [视口换算](../../deps/ppsspp-wasm/GPU/Common/GPUStateUtils.cpp) · [WebGL 深度范围约束](https://registry.khronos.org/webgl/specs/latest/1.0/#VIEWPORT_DEPTH_RANGE)

自动回归使用一个独立的 PSP 小程序。它先画近处的绿块，再画远处的红块，反转视口深度，两块重叠处应保留绿色。Android Firefox 运行打包后的核心，测试从画布截图读取左右对照区与重叠区。两侧正确而重叠区颜色错误时退出码为 1，通过为 0，启动失败或找不到对照区为 2。本次桌面 Chromium 在旧核心上也显示绿色，复验旧版时应保留能重现问题的 Android 图形环境。[场景源码](../../scripts/fixtures/reversed-depth/main.c) · [截图断言](../../scripts/test-webgl-depth.py)

在宿主机准备 PSPSDK、genisoimage、uv、ADB 和 geckodriver，在专用 Android 模拟器中安装 Firefox。为旧版和修复版分别启动配套的播放器预览，使用模拟器可访问的地址。若通过 ADB 反向转发本地预览，先为每个预览端口执行一次 `adb -s "$serial" reverse "tcp:$port" "tcp:$port"`。从仓库根目录构建一次测试镜像，对两个预览分别运行最后一条命令，使用同一份镜像。

```sh
fixture_src="$PWD/scripts/fixtures/reversed-depth"
fixture_out="$(mktemp -d)"
make -C "$fixture_out" -f "$fixture_src/Makefile" VPATH="$fixture_src" reversed-depth.iso
uv run --script scripts/test-webgl-depth.py "$player_url" "$fixture_out/reversed-depth.iso" \
  --android-serial "$serial" --geckodriver "$geckodriver" --screenshot "$screenshot"
```

复验时，为各版核心使用独立的站点存储，以相同网页、镜像、原始即时存档和渲染倍率进入同一机位。先观察固定景物，再用屏幕方向键转向、前进，把变化后的视角存入新槽。等本机同步完成后刷新，只重新选择游戏镜像，载入新槽并核对地标、小地图朝向和存档摘要。Android 模拟器与实体手机各自记录验收结果。

需要查看部署头信息检查或定位相关脚本位置时，请阅读[按职责定位源码](../code-map.md)或前往[8 MiB 分窗读取与断点下载恢复](windowed-iso-and-download.md)。

证据状态：除特别标注外，本页基于当前源码已确认。
