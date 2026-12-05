<div align="center">

<img src="assets/branding/vatrix-icon.png" alt="Vatrix" width="128" height="128">

# Vatrix · 混映

**把视频打乱成方块再上传，只有装了插件的人能看到原样。**

画面切块打乱、声音频谱翻转，传到哔哩哔哩或 YouTube 后，平台和路人看到的只是一片方块、听到的是听不懂的声音；<br>
观众装上 Vatrix 油猴脚本，打开播放页就会在浏览器里实时还原，画面和声音都回来。<br>
想要真正的加密，可以用<a href="#-高强度加密">高强度加密</a>：整个视频和声音用 seed 加密成数据方块，没有 seed 谁也解不开。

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
    <th width="50%">平台上、没装脚本的人看到的</th>
    <th width="50%">装了 Vatrix 脚本的人看到的</th>
  </tr>
  <tr>
    <td><img src="markdown/before.png" alt="打乱后上传到 B 站的画面"></td>
    <td><img src="markdown/after.png" alt="同一个视频在浏览器里还原后的画面"></td>
  </tr>
</table>

<p align="center"><sub>同一个 B 站视频、同一个播放页：左边是原始上传的画面，右边是脚本实时还原的画面。</sub></p>

## ✨ 它是怎么工作的

```mermaid
flowchart LR
    A["🎬 原视频"] -->|"Vatrix 打乱<br/>画面切块重排 · 声音频谱翻转"| B["🧩 方块视频"]
    B -->|"正常上传"| C[("哔哩哔哩 / YouTube")]
    C -->|"没装脚本"| D["只看到方块<br/>听不懂声音"]
    C -->|"装了 Vatrix 油猴脚本"| E["✅ 浏览器里实时还原<br/>画面 + 声音"]
```

- **画面**：切成方块，按 seed（一串数字或文字）决定的顺序重新排列，可选反色。平台照常转码，方块各自完整，还原时按同样的顺序搬回去。
- **声音**：164 Hz–10 kHz 的频谱上下翻转，听上去完全不像原声；再翻转一次就是原样，所以能在播放时实时还原。
- **片头二维码**：打乱后的视频开头有 1 秒二维码，写着还原需要的全部参数。脚本读到它就自动开始还原，观众什么都不用填。
- **还原在观众的浏览器里完成**：WebGL2 逐帧还原画面，AudioWorklet 实时还原声音，不经过任何服务器。

## 🚀 三步用起来

**① 下载**：在 [Releases](https://github.com/eternity4719/Vatrix/releases/latest) 下载对应的文件。

| 你是 | 下载 | 说明 |
|---|---|---|
| 上传者 · Windows | `Vatrix-<版本>-windows-x64.zip` | 免安装，解压后双击 `Vatrix.exe`；里面还有命令行版 `vatrix-cli.exe` |
| 上传者 · macOS | `Vatrix-<版本>-macos-arm64.dmg` / `-macos-x64.dmg` | Apple 芯片 / Intel |
| 上传者 · Linux | `vatrix-cli-<版本>-linux-x64.tar.gz` | 命令行版，见[下文](#-命令行linux--脚本) |
| 观众 | `vatrix.user.js` | 先装 [Tampermonkey](https://www.tampermonkey.net/)，再点开它安装，之后自动更新 |

**② 打乱并上传**：把视频拖进 Vatrix，参数一般不用动，点「**加密打乱**」。输出文件就在原视频旁边，正常上传到 B 站或 YouTube 即可。

**③ 观众观看**：装好脚本后打开这个视频的播放页，读到片头二维码就自动还原。入口在 B 站点赞栏「分享」右侧，YouTube 在点赞左侧。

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
- 拖进加密过的视频自动读出参数，一键还原，或在程序里直接还原播放
- 完成后一键「看还原效果」「复制观看参数」
- 支持竖拍视频、HDR（自动关闭反色）、显卡编码（超 4K 宽自动改用 CPU）
- 可暂停、可取消，失败或取消不会留下半截文件
- 高强度加密：整个视频和声音加密成数据方块，见[下文](#-高强度加密)

</td>
    <td width="50%" valign="top">

**油猴脚本**
- 哔哩哔哩：视频页、稍后再看、收藏夹「播放全部」、合集列表
- YouTube：观看页（Shorts 点菜单跳到普通播放页）
- 自动读片头；从中途开始播放时可「回片头识别」
- 记住每个视频的参数，下次打开直接还原
- 读不到片头时可以从简介导入，或手动填参数

</td>
  </tr>
</table>

<p align="center">
  <img src="markdown/panel.png" alt="油猴脚本面板" width="360">
  <br><sub>油猴脚本面板</sub>
</p>

## 💻 命令行（Linux / 脚本）

桌面程序的同一套功能和默认参数，适合服务器、批量处理和写脚本。Linux 版是静态链接的单个文件，需要系统里有 `ffmpeg`（如 `sudo apt install ffmpeg`）。

```bash
vatrix scramble 视频.mp4                 # 打乱，结束时打印输出路径和观看参数
vatrix scramble 视频.mp4 -o out --random-seed --cpu
vatrix restore  视频.vatrix-t40m0-inv.mp4  # 还原，参数从片头二维码读
vatrix restore  下载的.mp4 --width 1920 --height 1080 --tile 40 --invert --audio --seed 你的seed
vatrix probe    视频.mp4 --json           # 查看视频信息和读到的参数
vatrix scramble 视频.mp4 --strong        # 高强度加密，见下一节
```

输出文件路径打印到标准输出，进度和提示在标准错误；`Ctrl+C` 取消时不留半截文件，退出码 130。各子命令的 `--help` 列出全部选项。

## 🔒 高强度加密

打乱方块只是把画面挪了位置，每个方块里的内容还在，放大细看或用程序拼回去都有可能。高强度加密不切方块：
把整个视频（和声音）压缩后用 seed 加密，再画成满屏的数据方块上传。没有 seed，从画面里读不出任何东西。

- **怎么开**：桌面程序勾「高强度加密」，或命令行 `vatrix scramble 视频.mp4 --strong`。不填 seed 时自动生成 38 位随机数字，
  这样的 seed 没法靠一个个试猜出来；手填的短 seed、常见词很容易被试出来。
- **声音**：默认一起加密，上传后没装脚本的人听到的是静音；关掉「声音一起加密」（命令行 `--no-strong-audio`）则照旧频谱翻转。
- **观众**：装好油猴脚本，在 B 站**登录**后打开视频，读到片头二维码自动开始解密。没登录时 B 站只给 480P，数据读不出来。
- **本地播放**：把高强度加密的文件拖进桌面程序，点「还原播放」直接看，画面和声音都实时解密；片头里没有 seed 的，在右边填上。
- **和打乱方块比**：还原后没有方块之间的接缝，但视频要先压到约 2.5 Mbps 的 1080p30 才装得进去，画质会比原片糊一些。
- **限制**：在线观看暂时只支持 B 站；B 站转码偶尔损坏的帧会让画面停顿一下（不到 1 秒）；不能导出解密后的文件。

实测数据和格式说明见 [`pipeline/src/strong.rs`](pipeline/src/strong.rs) 与 [`scripts/experiment/video_modem_compare.sh`](scripts/experiment/video_modem_compare.sh)。

## 🎛️ 参数怎么选

参数一般保持默认就好。下面是实测结论，测法见 [`scripts/experiment/scramble_compare.sh`](scripts/experiment/scramble_compare.sh)：

| 参数 | 默认 | 建议 |
|---|---|---|
| **tile**（方块边长） | 40 | 只能选能整除视频宽高的值（1080p：20 / 24 / 30 / 40 / 60 / 120），这样平台不会再缩放一次。越大还原后越清楚，打乱后的画面也越容易看出内容 |
| **margin**（方块护边） | 0 | 传 B 站保持 0：平台会把超出 1080p 的画面缩回去，加护边反而更糊。只有 YouTube 1440p 以上才值得加 |
| **seed** | 内置默认值 | 任意数字或文字。勾「把 seed 写进二维码」，观众就不用另外输入 |
| **反色** | 开 | 打乱后的画面更难看出原内容，画质不受影响 |
| **音频频谱翻转** | 开 | 关掉的话声音就是原声 |

## ❓ 常见问题

<details>
<summary><b>这是加密吗？</b></summary>

分两种。默认的打乱方块不是加密，是可逆的打乱：拿到参数的人都能还原，作用是让画面和声音在平台上看不出、听不出原来的内容；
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
