Vatrix（混映）· Linux 命令行版
================================

把视频加密后上传，装了 Vatrix 油猴脚本的观众打开播放页就能看到原样。默认高强度加密（视频压缩加密后调制成数据方块，
只能传 B 站，观众要登录）；加 --tiles 改为打乱方块（画面分块打乱、声音频谱翻转，B 站和 YouTube 都能用）。
这个包是桌面程序的命令行版，功能和默认参数一样，适合服务器、批量处理和写脚本。
静态链接（musl），x86-64 的发行版都能直接运行，不依赖 glibc 版本。

准备
- 需要 ffmpeg 和 ffprobe：装系统的包即可（Debian / Ubuntu：sudo apt install ffmpeg），
  或放在 vatrix 旁边，或用环境变量 VATRIX_FFMPEG_DIR 指向它们所在的目录。
- chmod +x vatrix

用法
  ./vatrix scramble 视频.mp4                    高强度加密，输出放在视频旁边，结束时打印 seed
  ./vatrix scramble 视频.mp4 --tiles            打乱方块，结束时打印观看参数
  ./vatrix scramble 视频.mp4 --tiles -o 输出目录 --random-seed --cpu
  ./vatrix restore 视频.vatrix-t40m0-inv.mp4     还原打乱方块的视频，参数从片头二维码读
  ./vatrix restore 下载的.mp4 --width 1920 --height 1080 --tile 40 --invert --audio --seed 你的seed
                                                 读不到参数时手动给
  ./vatrix probe 视频.mp4                        查看视频信息和读到的参数（--json 输出 JSON）

- 正常结果（输出文件路径）打印到标准输出，进度和提示在标准错误，方便在脚本里接着用。
- 退出码：0 成功，1 出错，130 被 Ctrl+C 取消（不会留下半截文件）。
- ./vatrix --help 和各子命令的 --help 列出全部选项。

观众端
- 安装油猴脚本 vatrix.user.js（在同一个 Release 页面下载），打开视频就会自动还原。

项目主页：https://github.com/WJZ-P/Vatrix
