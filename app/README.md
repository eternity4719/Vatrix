# Vatrix 桌面端

Tauri 2 + React 19 + TypeScript，样式用 Linaria（`@linaria/react` 的 `styled` 语法，构建期提取为静态 CSS，零运行时）。
Rust 壳在 `src-tauri/`，是根 workspace 的成员，通过 path 依赖 `vatrix-core`。

## 命令

```text
npm install          # 首次
npm run tauri        # 开发：起 Vite（5173）并打开窗口，前后端都热更新（即 tauri dev）
npm run build        # 只构建前端到 dist/（tsc + vite）
npx tauri build      # 打包安装程序
```

在仓库根目录 `cargo build -p vatrix-app` / `cargo clippy --workspace` 也能编译壳。

仅生成可独立运行的程序、不创建安装包：先在 `app/` 执行 `npm run build`，再在仓库根目录执行
`cargo build --release -p vatrix-app --features tauri/custom-protocol`。
`custom-protocol` 用于内嵌已构建的前端，避免依赖 Vite 开发服务器。

开发端口是 5173/5174 而不是 Tauri 模板默认的 1420：Windows 的 Hyper-V 会保留 1331–1430 这一段，
`netsh interface ipv4 show excludedportrange protocol=tcp` 可以查看。

## 功能

标题栏上两个 tab：**加密**、**解密**，各自载入各自的视频。
加密页：拖入视频 → 选模式（默认高强度加密，取消勾选是打乱方块）和 seed 等参数 → 选输出目录（留空放在视频旁边）→「开始加密」，
加密前就能看到加密后的画面（高强度是真实加密调制出的载体帧），加密中实时显示原画和正在写出的帧；完成后「看效果」把输出送进解密页播放。
解密页：拖入加密过的视频，参数从片头二维码 / 元数据读出，直接播放（画面和声音实时解密）；打乱方块的视频还能「导出还原」，
读不到参数的可以打开「手动解密」照发布者给的参数填。加密过的视频拖进加密页会自动转到解密页。
下面关于 tile / margin 的说明都是打乱方块模式的。
tile 和 margin 是滑块，每个滑块下写着它的作用；这些值全都满足核心库的要求（偶数，margin ≤ 98）。
tile 只给能同时整除视频宽高的偶数档（16–256），这样不用补边、上传尺寸就是视频原尺寸：1080p 是 20 / 24 / 30 / 40 / 60 / 120，
720p 是 16 / 20 / 40 / 80。补边后的尺寸（tile 32 时 1080p 变 1920×1088）不是平台档位，会被平台再缩放一次，
实测还原画质低 8~9 VMAF（`scripts/experiment/scramble_compare.sh`）。没有两个以上整除档的尺寸（如 1366×768）退回 16–256、
步长 16，照旧补边。存下的 tile 换视频时就近取该视频的档位，存的值本身不变。默认 tile 40、margin 0。
margin 0–32、步长 4：上传画面按 (tile+2·margin)/tile 放大。平台把超出档位的画面缩回 1080p 时（B 站），实测加 margin 反而更糊；
只有平台保留更大尺寸、按像素给码率时（YouTube 1440p 以上）才有用。
滑块下方的信息栏显示载入的视频会被切成几列几行、一共多少格；补边或 margin 让上传尺寸变大时一并写出来
（tile 256 时 1080p 要补到 2048×1280，margin 32 会让画面成倍变大）。
载入的是加密文件时，tile 和 margin 取自它的片头 / 标签并锁定（旧文件可能是 40 这种滑块上没有的值），解密和播放都按它来。
每一步都有反馈：探测到的分辨率、帧率、时长；参数不合法时的提示；逐帧进度。
加密或解密进行中可以**暂停**：后端在帧与帧之间停下不再读解码器，两个 ffmpeg 进程阻塞在管道上、不占 CPU/GPU，
继续时从同一帧接着处理（`JobControl`）；暂停只作用于逐帧阶段，开头的音频处理跑完才会停住。

**应用内还原播放**：解密页载入文件后默认就在播放（右上角可切到「逐帧对比」）。文件经 Tauri 的 asset 协议流式读取
（支持 Range，可拖动进度）；只有载入过的文件会被加入 asset 协议的允许范围（`allow_playback`），配置里的 scope 为空。
asset 协议的响应带 `Access-Control-Allow-Origin`，`<video crossOrigin>` 的画面可以交给 WebGL、声音可以接进 Web Audio。
画面用浏览器脚本同一份 WebGL 还原器（`viewer/vatrix.js`），声音用同一份实时频谱翻转（`userscript/src/audio.js`），
两者经 Vite 别名 `@vatrix/viewer`、`@vatrix/audio` 直接从仓库引用。片头那一秒按原样显示；「还原：开 / 关」切换还原与原始画面；
空格播放 / 暂停，← / → 跳 5 秒，支持全屏。旧格式的分块倒放音频没法实时还原，会提示改用「导出还原」；
WebView 不认的编码（例如 WebView2 上没有扩展时的 HEVC）同样提示先导出。
预览下方的时间轴可以拖到任意一秒看那一帧（ffmpeg 截帧，拖动时只取最新位置，不排队）。
加密或解密进行中，预览变成上下对照：上面是当前读入的帧，下面是刚写出的帧，后端每约 100 ms 推一对
480 px 的 RGBA 小图（二进制 Channel，见 `pipeline/src/preview.rs`）；竖屏视频改为左右排列，两张图更大。
完成后同一时间轴同时拖动输入和输出（输出自动按片头的 1 秒对齐）。

界面：窗口不用系统边框，标题栏由应用自己绘制（拖动、双击最大化、最小化 / 最大化 / 关闭，需要
`capabilities/default.json` 里的 `core:window:allow-minimize` 等四项权限），「加密 / 解密」两个 tab 也在标题栏上。
左栏是视频（空时整栏都是拖放区），右栏是一张卡片：加密页是"加密设置"（模式开关、seed、各开关，打乱方块时还有 tile 与 margin 滑块和切分信息栏），
解密页是"解密参数"（读到的参数，锁定不可改，只有 seed 可填）。开关**默认全开**；原始尺寸只取自文件，不可改。
底栏一行是"输出到："、限宽的路径框和按钮，然后是进度与结果、当前页的一个操作按钮。任务只有一个：在一页运行时另一页也看得到进度。背景是一层缓慢上飘的像素小方块
（每帧按亚像素位置绘制，窗口隐藏时暂停，系统要求减少动效时静止），空拖放区的网格向右下漂移（transform 动画）。
所有状态变化都有过渡：按钮 hover 只改可插值的属性；开关的方块翻滚半圈过去，底色从左往右展开。
风格几乎不用圆角（2–4 px）。颜色分三层（页面、顶部受光的面板、内凹的输入框和画面区），主色是图标的
青 → 蓝 → 靛色带，紫色作第二色（解密按钮、输出画面标签）。这些都是 `src/global.css` 里的 CSS 变量，组件只引用变量。
设置保存在 localStorage 的 `vatrix.settings.v3`（默认值变化时换键，旧键里的值不再读取）。

- **任意尺寸都能处理**：宽高不是 tile 的整数倍时，打乱前把右边和下边补到整数倍（复制边缘像素，不是黑边），
  解密后裁回原尺寸。1920×1078 + tile 40 → 补 2 行按 1920×1080 处理。核心库本身仍要求整除，补边只在应用层。
- 加密输出命名 `<原名>.vatrix-t<tile>m<margin>.mp4`，音轨原样复制，并在 mp4 的 comment 元数据里写入
  `vatrix/1 width= height= tile= margin= source=WxH invert=0/1 intro= audio= mirror=0/1`（width/height 是补齐后的工作尺寸，source 是原尺寸，不含 seed）。
  开启反色时文件名增加 `-inv` 后缀，避免与相同参数的非反色输出混淆。
  再把这个文件拖回来，程序会自动认出并填好几何参数和反色状态；旧文件没有 invert 字段时默认关闭。
- **片头二维码**（默认开）：加密时在最前面加 1 秒片头：深蓝底，顶部是 logo 和“Vatrix”，下方白色圆角卡片里是二维码
  （H 级纠错，卡片连同静区占短边 60%），三者从第一帧起同时出现。所有尺寸按画面短边计算、整组上下居中，
  横屏、竖屏、方形、超宽屏都是同一构图；画面太小（logo 不足 24 像素）时只画二维码卡片。
  logo 和字标是 `pipeline/assets/` 下的 QOI 图片（`node scripts/generate-intro-assets.mjs` 从图标母版和 Segoe UI Bold 生成），
  由 `intro.rs` 自带的解码器读入、缩放后按透明度直接画进 YUV；`cargo run -p vatrix-pipeline --example intro_preview -- 2560x1376 720x1280`
  可导出各尺寸的预览图。二维码内容是核心库的 `IntroHeader`
  纯数字串——原始宽高、tile、margin、反色、音频加扰方式，勾选"把 seed 也写进二维码"后还包含数值化的 seed。
  音轨相应延后 1 秒（重编码为 AAC）。解密时自动跳过片头并把音轨裁回，输出时长与原片一致。
  探测文件时元数据缺失就从片头帧读码（`rqrr`），所以从平台下载回来的文件也能自动填参数；
  实测元数据抹掉并转码到 360p / 400 kbps 后仍可读。
- 解密输出命名 `<原名>.restored.mp4`。输入若被平台缩放过，会先按计划的上传尺寸缩回再还原。
- **音频加扰：频谱翻转**（默认关）：音轨统一重采样到 48 kHz，把 164 Hz–10 kHz 上下颠倒（核心库 `SpectrumMirror`，
  16384 点 STFT），低音和 10 kHz 以上原样保留，听不出音高、音色和性别。变换是自身的逆。
  音轨整体提前 8192 个样本（`MIRROR_STREAM_LATENCY` ≈ 171 ms，片头静音相应缩短、末尾补零，总时长不变）：
  油猴脚本在视频自己的声音上做固定 171 ms 延迟的实时翻转，输出正好回到与画面同步，不需要下载音轨。
  元数据写 `audio=0 mirror=1`，片头二维码 flags 第 1 位；解密时把音轨挪回再翻回。
  加密前和解密后都去掉 9.7 kHz 以上（`MIRROR_TREBLE_CUT_HZ`）：频段边缘的泄漏和编码噪声翻转后都落在那里，
  重低音会变成 10 kHz 的持续啸叫；上传的音轨里也就不再有明文的高音。
  实测（元数据以外全链路，192k AAC 往返）与不加扰的普通转码持平（21.7 对 21.3 dB）；上传的音轨与原音 SNR 约 −3 dB，即完全不相关。
- **旧格式**：更早的文件做过块内倒放（元数据 `audio=<ms>`，0.2.0 起还在倒放后翻转、片头带同步扫频音）。
  拖进来会自动认出并在面板上注明，解密时一并还原；新文件不再倒放。
- **显卡编码**（默认开）：启动时依次让 `h264_nvenc`、`h264_amf`、`h264_qsv` 试编一帧（ffmpeg 列出的编码器不等于驱动可用），
  第一个成功的用于加密和解密的输出，面板上会显示检测结果；都不可用时静默回退 libx264 `medium` crf 16，结果里也会写明实际用的编码器。
  硬件编码器的质量参数按 VMAF 对齐到 libx264 的档位：NVENC `p4` cq 19 与 x264 质量相当、体积小约 10%、整条管道快 3.5 倍
  （2560×1376 混淆内容实测约 270 fps，此时瓶颈变成管道本身）；AMF 用 cqp 17/19，Ryzen 核显上质量略低于 x264；QSV 未实测。
  整条管道不用 GPU 做别的事，解码和分块复制都在 CPU，占比不到 5%。
- seed 可以是数字或任意文字，规则见核心库 `seed_from_text`。
- 启动时可通过第一个命令行参数或 `VATRIX_OPEN` 环境变量直接打开一个视频。
- 参数保存在 localStorage，下次打开沿用。
- **反色默认开启**，还原方必须与加密方一致。启用时先统一为有限范围 YUV，再在 Rust 中原地反色；输出标记为有限范围。
  只面向 SDR：加密带 PQ/HLG 标记的 HDR 输入时自动不做反色（片头和元数据照实写 invert=0，完成后提示）；
  解密时遇到要求反色的 HDR 输入则报错。超范围样本会裁剪，不承诺有损编码后的逐字节还原。

ffmpeg 的查找顺序：`VATRIX_FFMPEG_DIR` → 可执行文件旁边 → 开发仓库的 `tools/ffmpeg` → PATH。
打包时的 sidecar 配置还没做。

## 结构

- `src/App.tsx` — 状态与流程：两页各自的视频、加密设置与解密文件自带的参数、唯一的任务
- `src/global.css` — 设计变量（颜色、圆角、字体）与全局基础样式
- `src/components/TitleBar.tsx` — 自绘标题栏、「加密 / 解密」tab 与窗口按钮
- `src/components/SourcePanel.tsx` — 拖放区、文件信息、可拖动时间轴与输入 / 输出对照（Tauri 原生拖放 + 文件对话框），解密页的「播放 / 逐帧对比」切换
- `src/components/Player.tsx` — 应用内播放器：asset 协议流式读取，WebGL 实时还原画面、AudioWorklet 实时还原声音，自带进度、音量、全屏
- `src/vatrix-modules.d.ts` — 播放器从仓库引用的浏览器模块（`viewer/vatrix.js`、`userscript/src/audio.js`）的类型声明
- `src/components/PixelField.tsx` — 背景的像素动画
- `src/components/PlanPanel.tsx` — 右栏卡片：加密页的"加密设置"、解密页的"解密参数"（含手动解密）
- `src/components/ActionBar.tsx` — 输出位置、进度与结果、加密 / 解密按钮
- `src/components/ui.tsx` — 共用的 Linaria 基础组件：卡片、输入框、步进器、开关、按钮、徽章、进度条
- `src/ipc.ts` — Tauri 命令的类型化封装
- `src-tauri/src/lib.rs` — 命令：`plan_preview`、`initial_file`、`probe_video`、`snapshot`、`scramble_preview`、`run_job`（进度走 `Channel`）、暂停、取消

处理视频的部分在仓库根下的 `pipeline/` crate，桌面端和命令行（`cli/`）共用，不依赖 Tauri：

- `pipeline/src/ffmpeg.rs` — ffmpeg 子进程：探测、截帧、解码 → 核心库 → 编码的管道
- `pipeline/src/intro.rs` — 片头二维码的渲染（`qrcode`）与读取（`rqrr`）
- `pipeline/src/settings.rs` — 默认值（读本目录的 `src/default-settings.json`）、tile 档位、观看参数文本，给命令行用
- `pipeline/tests/pipeline.rs` — 用真实 ffmpeg 跑一遍加密 → 解密；找不到 ffmpeg 或样例视频时跳过
- `pipeline/tests/invert_pipeline.rs` — 自动合成有限/全范围源片，验证反色、元数据、往返还原及关闭反色的差异

## Linaria 注意事项

- 组件里 `styled.div<{ active: boolean }>` 的动态插值会编译成 CSS 变量，由一个很小的运行时在渲染时设置；静态部分全部进 CSS 文件。
- `vite.config.ts` 里 `wyw({ include: ["**/*.{ts,tsx}"], prefixer: false })`：WebView2 是 Chromium，不需要旧浏览器前缀。
- 全局样式（reset、字体）放在 `src/global.css`，不走 Linaria。
