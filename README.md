<div align="center">

<img src="assets/branding/vatrix-icon.png" alt="Vatrix" width="128" height="128">

# Vatrix · 混映

**视频先打乱或加密再上传，只有装了插件的人能看到原样。**

两种模式（默认高强度加密），观众端都在浏览器里实时还原，不经过任何服务器：<br>
<b>打乱方块</b>：画面切块按 seed 重排、声音频谱翻转，平台和路人看到的是一片方块、听到的是听不懂的声音；画质接近原片，B 站和 YouTube 都能用。<br>
<b><a href="#-高强度加密">高强度加密</a></b>：整段视频压缩后用 AES-256-GCM 加密，再经纠错编码调制成满屏的数据方块上传，相当于把视频平台当成一条数字信道；<br>
观众端解调、纠错、解密后播放。没有 seed 什么也解不出来，画面没有方块接缝，但清晰度受信道容量限制（约 2.5 Mbps 的 1080p30）。

[![Release](https://img.shields.io/github/v/release/eternity4719/Vatrix?style=for-the-badge&color=3b82f6&label=最新版本)](https://github.com/eternity4719/Vatrix/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/eternity4719/Vatrix/total?style=for-the-badge&color=6366f1&label=下载)](https://github.com/eternity4719/Vatrix/releases)
[![Stars](https://img.shields.io/github/stars/eternity4719/Vatrix?style=for-the-badge&color=22d3ee&label=Star)](https://github.com/eternity4719/Vatrix/stargazers)
<br>
![Windows](https://img.shields.io/badge/Windows-0078D4?style=flat-square&logo=windows&logoColor=white)
![macOS](https://img.shields.io/badge/macOS-000000?style=flat-square&logo=apple&logoColor=white)
![Linux 命令行](https://img.shields.io/badge/Linux_命令行-FCC624?style=flat-square&logo=linux&logoColor=black)
![哔哩哔哩](https://img.shields.io/badge/哔哩哔哩-00A1D6?style=flat-square&logo=bilibili&logoColor=white)
![YouTube](https://img.shields.io/badge/YouTube-FF0000?style=flat-square&logo=youtube&logoColor=white)

[**下载**](https://github.com/eternity4719/Vatrix/releases/latest) · [**怎么用**](#-三步用起来) · [**命令行**](#-命令行linux--脚本) · [**常见问题**](#-常见问题) · [**反馈**](https://github.com/eternity4719/Vatrix/issues)

</div>

<br>

<table>
  <tr>
    <th width="16%"></th>
    <th width="42%">平台上、没装脚本的人看到的</th>
    <th width="42%">装了 Vatrix 脚本的人看到的</th>
  </tr>
  <tr>
    <th>打乱方块</th>
    <td><img src="markdown/before.png" alt="打乱后上传到 B 站的画面"></td>
    <td><img src="markdown/after.png" alt="同一个视频在浏览器里还原后的画面"></td>
  </tr>
  <tr>
    <th>高强度加密</th>
    <td><img src="markdown/strong-before.png" alt="高强度加密后的载体画面：满屏数据方块"></td>
    <td><img src="markdown/strong-after.png" alt="同一时刻解调、解密后的画面"></td>
  </tr>
</table>

<p align="center"><sub>上排：同一个 B 站视频、同一个播放页，左边是原始上传的画面，右边是脚本实时还原的画面。<br>
下排：高强度加密的载体画面和同一时刻解密出的画面（本地播放，解出的画面与原片对比 PSNR 36–39 dB）。</sub></p>

## ✨ 它是怎么工作的

### 打乱方块

```mermaid
flowchart LR
    A["🎬 原视频"] -->|"Vatrix 打乱<br/>画面切块重排 · 声音频谱翻转"| B["🧩 方块视频"]
    B -->|"正常上传"| C[("哔哩哔哩 / YouTube")]
    C -->|"没装脚本"| D["只看到方块<br/>听不懂声音"]
    C -->|"装了 Vatrix 油猴脚本"| E["✅ 浏览器里实时还原<br/>画面 + 声音"]
```

- **画面**：切成方块，按 seed（一串数字或文字）生成的伪随机置换重新排列，可选反色。平台照常转码，方块各自完整，还原时做逆置换搬回去。
- **声音**：164 Hz–10 kHz 的频谱上下翻转，听上去完全不像原声；翻转是自逆的，再翻一次就是原样，所以能在播放时实时还原。
- **片头二维码**：开头 1 秒二维码写着还原需要的全部参数。脚本读到它就自动开始还原，观众什么都不用填。
- **还原在观众的浏览器里完成**：WebGL2 逐帧做逆置换，AudioWorklet 实时翻回频谱。

### 高强度加密

```mermaid
flowchart LR
    A["🎬 原视频"] -->|"信源编码<br/>H.264 2.5 Mbps + Opus 64k"| B["记录流"]
    B -->|"AES-256-GCM<br/>密钥 = PBKDF2(seed)"| C["密文"]
    C -->|"RS(255,191) 信道编码<br/>交织"| D["码字"]
    D -->|"调制<br/>8×8 像素符号 · 4 bit/符号"| E["📺 载体视频"]
    E -->|"上传 · 平台转码"| F[("哔哩哔哩")]
    F -->|"解调 → 纠错 → 解密 → 解码"| G["✅ 原视频"]
```

把视频平台当成一条有噪声的数字信道：发送端把加密后的数据**调制**成画面，平台转码相当于信道噪声，接收端**解调**、纠错、解密，再解码播放。原理和细节见[下文](#-高强度加密)。

## 🚀 三步用起来

**① 下载**：在 [Releases](https://github.com/eternity4719/Vatrix/releases/latest) 下载对应的文件。

| 你是 | 下载 | 说明 |
|---|---|---|
| 上传者 · Windows | `Vatrix-<版本>-windows-x64.zip` | 免安装，解压后双击 `Vatrix.exe`；里面还有命令行版 `vatrix-cli.exe` |
| 上传者 · macOS | `Vatrix-<版本>-macos-arm64.dmg` / `-macos-x64.dmg` | Apple 芯片 / Intel |
| 上传者 · Linux | `vatrix-cli-<版本>-linux-x64.tar.gz` | 命令行版，见[下文](#-命令行linux--脚本) |
| 观众 | `vatrix.user.js` | 先装 [Tampermonkey](https://www.tampermonkey.net/)，再点开它安装，之后自动更新 |

**② 加密并上传**：在 Vatrix 的「加密」页拖进视频，参数一般不用动，点「**开始加密**」。默认是高强度加密，输出文件就在原视频旁边，正常上传到 B 站即可；
要传 YouTube、或者想要更接近原片的画质，取消勾选「**高强度加密**」，换成打乱方块。

**③ 观众观看**：装好脚本后打开这个视频的播放页，读到片头二维码就自动还原（高强度加密的视频要登录 B 站）。入口在 B 站点赞栏「分享」右侧，YouTube 在点赞左侧。

<p align="center">
  <img src="markdown/app.png" alt="Vatrix 桌面程序：左边是原画和打乱预览，右边是参数" width="92%">
  <br><sub>桌面程序：调参数时就能看到打乱效果。</sub>
</p>

## 🧰 功能一览

<table>
  <tr>
    <td width="50%" valign="top">

**桌面程序**
- 加密前实时预览打乱效果
- 「加密」「解密」两页分开：加密页预览加密效果，解密页读出参数直接播放；拖错页会自动转过去
- 完成后一键「看效果」「复制观看参数」
- 支持竖拍视频、HDR（自动关闭反色）、显卡编码（超 4K 宽自动改用 CPU）
- 可暂停、可取消，失败或取消不会留下半截文件
- 高强度加密：整个视频和声音加密后调制成载体视频；加密好的文件可以直接在程序里解密播放，见[下文](#-高强度加密)

</td>
    <td width="50%" valign="top">

**油猴脚本**
- 哔哩哔哩：视频页、稍后再看、收藏夹「播放全部」、合集列表
- YouTube：观看页（Shorts 点菜单跳到普通播放页）
- 自动读片头；从中途开始播放时可「回片头识别」
- 记住每个视频的参数，下次打开直接还原
- 读不到片头时可以从简介导入，或手动填参数
- 高强度加密：B 站登录后按 1080P 拉载体流，在 Worker 里实时解调、解密，画面和声音同步播放

</td>
  </tr>
</table>

<p align="center">
  <img src="markdown/panel.png" alt="油猴脚本面板" width="360">
  <br><sub>油猴脚本面板</sub>
</p>

## 💻 命令行（Linux / 脚本）

桌面程序的同一套功能和默认参数，适合服务器、批量处理和写脚本：默认高强度加密，加 `--tiles` 换成打乱方块。Linux 版是静态链接的单个文件，需要系统里有 `ffmpeg`（如 `sudo apt install ffmpeg`）。

```bash
vatrix scramble 视频.mp4                 # 高强度加密，结束时打印输出路径和 seed
vatrix scramble 视频.mp4 --tiles         # 打乱方块，结束时打印观看参数
vatrix scramble 视频.mp4 --tiles -o out --random-seed --cpu
vatrix restore  视频.vatrix-t40m0-inv.mp4  # 还原打乱方块的视频，参数从片头二维码读
vatrix restore  下载的.mp4 --width 1920 --height 1080 --tile 40 --invert --audio --seed 你的seed
vatrix probe    视频.mp4 --json           # 查看视频信息和读到的参数
```

输出文件路径打印到标准输出，进度和提示在标准错误；`Ctrl+C` 取消时不留半截文件，退出码 130。各子命令的 `--help` 列出全部选项。

## 🔒 高强度加密

打乱方块只是对画面做置换，每个方块里的像素还在，放大细看或用程序拼回去都有可能。高强度加密不切方块，
而是把视频平台当成一条有噪声的数字信道：原视频重新压缩后加密，加上纠错码，**调制**成一段满屏数据方块的载体视频上传；
观众端从平台的转码画面里**解调**出比特，纠错、解密，再解码播放。载体画面里只有密文，没有 seed 读不出任何东西。

- **怎么开**：桌面程序和命令行默认都是高强度加密（桌面取消勾选、命令行加 `--tiles` 换回打乱方块）。不填 seed 时自动生成 38 位随机数字，
  这样的 seed 没法靠一个个试猜出来；手填的短 seed、常见词很容易被试出来。
- **声音**：默认一起加密，上传后没装脚本的人听到的是静音；关掉「声音一起加密」（命令行 `--no-strong-audio`）则照旧频谱翻转。
- **观众**：装好油猴脚本，在 B 站**登录**后打开视频，读到片头二维码自动开始解密。没登录时 B 站只给 480P，数据读不出来。
- **本地播放**：把高强度加密的文件拖进桌面程序的「解密」页直接看，画面和声音都实时解密；片头里没有 seed 的，在右边填上。
- **片头没了也能看**：加密完点「复制观看参数」（命令行在结束时打印），得到一行 `Vatrix高强度 salt=… codec=… fps=30 audio=opus`，
  贴进视频简介。片头被剪掉或读不出时，插件从简介里读这一行；桌面程序在「解密」页打开「手动解密」→「高强度加密的视频」，把这一行贴进去。
  盐（salt）每个视频随机生成，片头和这一行是仅有的两处，都没有就解不开。
- **和打乱方块比**：还原后没有方块之间的接缝，但视频要先压到约 2.5 Mbps 的 1080p30 才装得进去，画质会比原片糊一些。
- **限制**：在线观看暂时只支持 B 站；B 站转码偶尔损坏的帧会让画面停顿一下（不到 1 秒）；不能导出解密后的文件。

### 原理

| 层 | 发送端（加密） | 接收端（解密） |
|---|---|---|
| 信源编码 | 原片缩放到 1080p30，H.264（x264，默认 2500 kbps，GOP 1 秒，无 B 帧）；声音 Opus 64 kbps、每包 20 ms | WebCodecs `VideoDecoder` / `AudioDecoder` |
| 复用 | 视频帧和声音包按时间顺序排成一条记录流（长度、类型、序号、数据），配速填充保证每条记录不早于它的播放时刻出现，从任意位置拖进来都能接上 | 按帧号拼接记录，丢帧后在下一个记录起点重新同步 |
| 加密 | AES-256-GCM 认证加密，每个载体帧一个 nonce（含帧号）；密钥由 seed 经 PBKDF2-HMAC-SHA256 20 万轮派生，每个视频 16 字节随机盐 | GCM 标签校验不过的帧整帧丢弃，错数据不会进解码器 |
| 信道编码 | Reed–Solomon RS(255,191)，GF(2⁸)，每码字 64 个校验字节；一帧 63 个码字按字节交织铺满全帧，局部损坏分散到许多码字 | 错误加擦除译码：先按纠错上限 32 字节译；译不了时把解调可靠度最低的 16~48 个字节标成擦除再译（2e + f ≤ 64） |
| 调制 | 1920×1080、YUV 4:2:0 画面切成 240×135 个 8×8 像素符号；亮度 4 电平（2 bit，格雷码）、U/V 色度各 2 电平（各 1 bit），每符号 4 bit；第 0 行是参考行，列出全部电平组合 | 每个符号只取中心 6×6 亮度、2×2 色度的均值（边缘有转码串扰），按参考行实测电平定判决门限（自适应校准），离门限的距离作为软信息 |
| 载体 | 片头 1 秒 02 版二维码（帧率、编码、盐、声音方式、可选 seed），之后是载体帧，x264 CRF 16 编码上传 | 读片头取参数；B 站按 1080P 档 Range 拉流，本地文件按关键帧分段读 |

**信道容量**：每帧 134 行 × 240 = 32 160 个数据符号 × 4 bit = 16 080 字节 → 63 个码字 × 191 = 12 033 字节密文 →
去掉 16 字节 GCM 标签和 8 字节帧头，剩 12 009 字节有效载荷，× 30 帧 ≈ **2.88 Mbps**（码率 191/255 ≈ 0.75），其中约 2.5 Mbps 给视频、64 kbps 给声音，其余是记录头和配速余量。

**实测**（B 站，2026-12）：登录后的 1080P 档转码后，每帧字节误码率稳定在 6~8%，在 RS 每码字 12.5% 的纠错上限以内，30 秒内坏 0~7 帧；
没登录只给 480P，分辨率不够分辨 8×8 的符号。各档能传的码率见 [`scripts/experiment/video_modem_compare.sh`](scripts/experiment/video_modem_compare.sh)，
格式的权威定义在 [`pipeline/src/strong.rs`](pipeline/src/strong.rs)（编码）和 [`viewer/strong.js`](viewer/strong.js)（解码），两边有逐字节一致的测试。

## 🎛️ 参数怎么选

参数一般保持默认就好。高强度加密（默认）只有三个参数：

| 参数 | 默认 | 建议 |
|---|---|---|
| **seed** | 38 位随机数字（约 126 bit） | 别用短数字或常见词：PBKDF2 只能拖慢暴力尝试，挡不住字典 |
| **声音一起加密** | 开 | 关掉则照旧频谱翻转，音质好些，但旋律和节奏听得出来 |
| **隐藏视频码率** | 2500 kbps | 命令行 `--video-kbps` 可在 300–2700 之间调；信道一共约 2.88 Mbps，还要留给声音和记录头 |

打乱方块的参数，下面是实测结论，测法见 [`scripts/experiment/scramble_compare.sh`](scripts/experiment/scramble_compare.sh)：

| 参数 | 默认 | 建议 |
|---|---|---|
| **tile**（方块边长） | 40 | 只能选能整除视频宽高的值（1080p：20 / 24 / 30 / 40 / 60 / 120），这样平台不会再缩放一次。越大还原后越清楚，打乱后的画面也越容易看出内容 |
| **margin**（方块护边） | 0 | 传 B 站保持 0：平台会把超出 1080p 的画面缩回去，加护边反而更糊。只有 YouTube 1440p 以上才值得加 |
| **seed** | 桌面程序沿用上面那个；命令行 `--tiles` 不给 seed 时用内置默认值 | 任意数字或文字。勾「把 seed 写进二维码」，观众就不用另外输入 |
| **反色** | 开 | 打乱后的画面更难看出原内容，画质不受影响 |
| **音频频谱翻转** | 开 | 关掉的话声音就是原声 |

## ❓ 常见问题

<details>
<summary><b>这是加密吗？</b></summary>

分两种。打乱方块不是加密，是可逆的打乱：拿到参数的人都能还原，作用是让画面和声音在平台上看不出、听不出原来的内容；
方块里的画面还在，用程序拼回去也有可能。

[高强度加密](#-高强度加密)是真加密：视频和声音压缩后用 AES-256-GCM 加密，密钥由 seed 经 PBKDF2 算出，每个视频的盐随机。
没有 seed 就解不开；用 38 位随机数字的 seed，全世界的显卡一起试也要远超宇宙年龄的时间。
</details>

<details>
<summary><b>没装脚本的人看到什么？</b></summary>

打乱方块模式：一片打乱的方块，声音是翻转过的，听不懂。高强度加密：满屏雪花一样的数据方块，声音一起加密时是静音。
两种都是开头 1 秒 Vatrix 的二维码。
</details>

<details>
<summary><b>手机能看吗？</b></summary>

暂时不行。还原依赖电脑浏览器里的油猴脚本，手机版 B 站和 YouTube 还不支持。
</details>

<details>
<summary><b>画质会变差多少？</b></summary>

打乱方块模式：视频要经过 Vatrix 编码和平台转码两次压缩，方块边缘会有轻微接缝。用默认参数传 B 站 1080p，插画类视频还原后的画质和直接上传相差不大（VMAF 约 91 对 92）；细节特别多的游戏画面损失大一些。tile 越大越接近原画质。

高强度加密：没有方块接缝，但视频只能压到约 2.5 Mbps 的 1080p30 再藏进数据里，细节比原片糊一些，大致是普通在线视频的中档清晰度。
</details>

<details>
<summary><b>视频被平台转成了 Shorts 怎么办？</b></summary>

竖屏或方形、3 分钟以内的视频传 YouTube 会自动变成 Shorts，那个播放器上还原不了。在 Shorts 页面点油猴菜单「Vatrix：还原参数」，会跳到同一个视频的普通播放页，在那里还原。
</details>

<details>
<summary><b>从中间开始播放没有自动还原？</b></summary>

脚本只在开头 1.5 秒内自动读二维码。续播或带时间点的链接会跳过片头，打开 Vatrix 面板点「回片头识别」：会跳回片头读完参数，再回到原来的进度。
</details>

<details>
<summary><b>片头里没有 seed 怎么办？</b></summary>

上传者没把 seed 写进二维码时，脚本第一次打开会弹出面板，在 seed 框里填上传者给的 seed，按回车即可。之后同一个视频会记住。
</details>

## 🛠️ 技术栈与项目结构

| 部分 | 技术 | 位置 |
|---|---|---|
| 核心库 | Rust：分块置换、片头协议（含高强度的 02 版）、频谱翻转，无依赖 | [`src/`](src) |
| 视频流水线 | Rust：ffmpeg 子进程、片头二维码、高强度加密编码（RS 纠错、AES-256-GCM），桌面端和命令行共用 | [`pipeline/`](pipeline) |
| 桌面程序 | Tauri 2 + React + TypeScript + Linaria | [`app/`](app) · [说明](app/README.md) |
| 命令行 | Rust + clap | [`cli/`](cli) |
| 油猴脚本 | 原生 JS + WebGL2 + AudioWorklet，与核心库逐位一致；高强度解密在 Worker 里用 WebCodecs | [`userscript/`](userscript) · [说明](userscript/README.md) |
| 网页还原器 | 浏览器里还原本地文件，开发调试用 | [`viewer/`](viewer) |

**从源码构建**：需要 Rust 1.85+ 和 Node 22，以及 ffmpeg（Windows 上运行 `scripts/fetch-ffmpeg.ps1` 下载到 `tools/ffmpeg`，其他平台用系统的）。

```bash
cargo build --release -p vatrix-cli          # 命令行
cd app && npm ci && npx tauri build          # 桌面程序
cd userscript && npm test && node build.mjs  # 油猴脚本
```

**发版**：把 `app/src-tauri/tauri.conf.json`、`app/package.json`、`userscript/package.json` 和 `app/src-tauri`、`pipeline`、`cli` 三个 `Cargo.toml` 里的版本号一起改掉，重新构建油猴脚本，推到 `main`。GitHub Actions 发现这个版本还没发布过，就会构建全部安装包并发布。

---

<div align="center">

如果觉得有用，欢迎点个 ⭐

友情链接：[LINUX DO](https://linux.do/)

</div>
