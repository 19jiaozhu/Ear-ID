# Ear-ID · 耳机听阈补偿测试与APO预设合并工具

<p align="center"><img src="docs/images/brand.png" width="260" alt="Ear-ID · 个人听感实验室"></p>

Ear-ID 是一个**纯本地、离线运行**的单页小工具：用纯音听阈了解左右耳在各频段的相对听敏，生成左右耳独立的参数均衡（PEQ）补偿，并导出可导入 **Peace / Equalizer APO** 的预设。也可以导入你已有的 APO 预设，与听阈补偿按声道精确串联后合并导出。

直接用新版 **Edge / Chrome** 打开 [`index.html`](index.html) 即可使用（`file://` 可运行），无需安装、构建、服务器或联网。

> ⚠️ 这是个人听感实验工具，**不是医疗器械**，不能诊断或治疗听力损失。出现耳鸣、耳痛、眩晕等不适请立即停止并咨询专业人士。
>
> **v3.0**：盲听偏好模块已移除，合并导出的第二来源只保留「导入已有 APO 预设」；听阈补偿三档强度、历史 JSON 导入与合并导出保留。

## 功能一览

- **双耳相对听阈**：100 Hz–12.8 kHz 九个频点（1 kHz 复测一次）+ 可选 16 kHz（仅记录）；随机顺序、静音诱饵、每试次可重听一次、可信度提示。
- **三档听阈补偿**：轻 / 标准（默认）/ 强，按左右耳分别设计滤波器；带低频提升、中高频衰减、12.8 kHz 空气感专项上限，极端点降权与低可信度收缩。强度可随时切换并立即重算，无需重测。
- **导入历史听阈**：支持旧版 `earid.report/2.0`、当前 `earid.report/3.0` 及原始 `thresholdResult`；保留原始数据、用当前算法与强度重新计算。
- **已有 APO 预设合并**：`听阈补偿 + 导入的已有 APO 预设`，原链按声道精确串联、不做增益相加，旧 Preamp 不叠加并按最终完整链重算；未解析指令逐行列出，确认后才允许合并。
- **完全本地**：无网络请求、无统计、无上传；结果仅保存在本机浏览器。

## 快速开始

1. 用 Edge / Chrome 打开 `index.html`。
2. 关闭 Peace 的 EQ / 退出 Peace、关闭系统空间音效与音频增强；把目标耳机设为默认播放设备，系统音量调到平时安静听歌的舒适位置并全程不变。
3. 准备页勾选确认、点左右耳提示音确认声道没戴反；点「播放参考音」，用滑块调到**清楚、舒适、不震耳**（数字峰值 −42…−7 dBFS，默认 −12 dBFS，不是真实声压级 dB SPL）。
4. 「开始听阈测试」→ 完成后进入报告 → 选择强度档位、下载 APO / JSON。
5. 若已有 APO 预设：在报告底部「合并导出」选择 `.txt` / `.peace` 导入，检查后下载合并预设或合并记录 JSON。

> 参考音的淡入淡出与防削波余量仅用于避免爆音，不等于听力保护；不适请立即停止休息。页面右上角「■ 停止声音」或 `Esc` 可随时停止当前播放。

## 补偿强度

| 档位 | 缩放 | 通用单点上限（提升 / 衰减） | 100–200 Hz 提升上限 | 3.2–6.4 kHz 衰减上限 | 12.8 kHz 提升上限 | 极端点权重 |
|---|---|---|---|---|---|---|
| 轻 gentle | 50% | +6 / −6 dB | +4 dB | −3 dB | +3 dB | ×0.5 |
| **标准 standard（默认）** | **60%** | **+8 / −8 dB** | **+6 dB** | **−4 dB** | **+5 dB** | **×0.5** |
| 强 strong | 100% | +12 / −12 dB | +12 dB | −12 dB | +12 dB | ×1 |

- 每耳以相对 1 kHz 的听阈为输入；正值提升、负值衰减；`|相对听阈| > 18 dB` 标记为极端点并提示复测（轻/标准降权 ×0.5，强档仅提示、不降权）。
- 可信度 `warn` 再收缩 ×0.8、`low` ×0.5；触顶频点会被上限截断并在报告标出。
- 使用 PK 滤波器（Q=1.4）拟合平滑曲线；左右耳独立，APO 以 `Channel: L` / `Channel: R` 分声道导出，Preamp 按实际链最大提升自动预留余量。

## 导入已有 APO 预设

- 支持 `Preamp`、`Channel: L/R/L R/all`、`Filter n: ON/OFF PK|LSC|HSC Fc … Hz Gain … dB Q …`（Fc/Gain/Q 均需）；`OFF` 跳过并计数。
- `GraphicEQ`、`Include`、`VST` 等未解析指令会**逐行列出来源行号、原文与原因**，未经勾选确认不会忽略；只有未解析内容、没有可用滤波器的文件会直接判为不可用。
- 已有预设只在本页内存中解析，不保存原文件名或路径，不改写原文件；刷新后需重新导入。

| 产物 | 文件名 |
|---|---|
| 听阈 APO / JSON | `Ear-ID_Preset_<时间>.txt` / `Ear-ID_Report_<时间>.json` |
| 合并 APO / JSON | `Ear-ID_Combined_<时间>.txt` / `Ear-ID_Combined_<时间>.json` |

平直结果或听阈数据不足时不提供空的/不可靠的 APO 预设，只提供 JSON。

## 界面预览

### 准备页

![准备页：直通原声准备、耳机与参考音量](docs/images/01-setup.png)

### 听阈报告

![双耳相对听敏曲线与说明](docs/images/02-threshold-report.png)

<details>
<summary>展开：双耳相对听阈明细表</summary>

![双耳相对听阈明细表](docs/images/03-threshold-detail.png)

</details>

### 听阈补偿与强度切换

![听阈补偿报告：三档强度与左右耳补偿曲线](docs/images/04-compensation-report.png)

### 听阈 APO 导出

![听阈 APO 预设与导出按钮](docs/images/06-threshold-export.png)

### 合并导出：听阈补偿 + 已有 APO 预设

![合并导出：选择已有 APO 预设作为第二来源](docs/images/05-combined-export.png)

## 测试

```bash
node tests/test-dsp.cjs          # DSP / 三档补偿 / APO 生成（6 组）
node tests/test-import-merge.cjs # 导入 / APO 解析 / 精确合并（8 组）
node tests/e2e-dom.cjs           # DOM/WebAudio 桩 E2E（4 场景）
```

可选私有历史报告只读回归：`EARID_PRIVATE_REPORT='<报告路径>.json' node tests/test-import-merge.cjs`。

以上均为逻辑/自动化测试，不代表人耳听感；详细数据契约、验证记录与后续计划见内部交接文档（不随公开仓库发布）。

## 隐私与文件

- 无网络请求、无第三方脚本、无录音、无上传；参考音量、强度档位与听阈结果仅存本机 `localStorage`（`earid_state_v4`）。
- 不包含盲听偏好、内置音乐/音频素材或本地歌曲加载功能；旧版本地存储中的偏好字段会在迁移到 v4 时丢弃。
- 仓库公开文件：`index.html`、`README.md`、`AGENTS.md`、`.gitignore`、`assets/`（5 个代码/样式文件）、`tests/`（3 个测试）、`docs/images/`（本 README 截图）。个人测试数据、交接笔记、临时文件、试听候选等由 `.gitignore` 或发布包排除，不随公开仓库发布。

```
Ear-ID/
├─ index.html              单页入口（准备 / 听阈 / 报告与合并导出）
├─ README.md
├─ assets/                 app.js · dsp.js · report-io.js · apo.js · styles.css
├─ tests/                  test-dsp.cjs · test-import-merge.cjs · e2e-dom.cjs
└─ docs/images/            README 使用的 logo 与 6 张界面截图
```
# 如果你这个工具对你用帮助，请给我一颗⭐，谢谢！
