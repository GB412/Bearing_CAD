# BearingCAD Studio — 滑动轴承与滚动轴承 CAD 工作台

**先看文档：**[项目结构](docs/PROJECT_STRUCTURE.md) · [文档索引](docs/README.md) · [本地部署](docs/LOCAL_SETUP.md) · [RoBAS 资源与二维出图](docs/robas-local-deployment.md)。

前端代码分别位于 `frontend/rolling/`、`frontend/sliding/`，前端单元测试在 `tests-js/`；两张入口 HTML 保留在仓库根目录，原有浏览器地址不变。Python CAD 引擎仍位于 `bearing_cad/`，Windows CADImport 桥接器仍位于 `bridge/cadimport/`。

在已配置本机资源的 Windows 环境中，可直接运行 `.\scripts\run_bearing_cad_with_robas.ps1` 启动完整二维/三维工作台；GitHub 提交只应包含源码和 `config/robas.local.example.json`，不包含商业 CADImport 或 RoBAS 原始资源。

这个仓库包含**两个不同的工作台**：

- **滚动轴承 CAD 工作台**（`rolling.html`）：深沟球、圆柱滚子 N/NU/NJ/NF/NUP、角接触球三类功能级三维模型；可选对应保持架、独立零件、真实 CadQuery/OCCT B-Rep、STEP/STL、几何质量与参数快照。
- **滑动轴承 CAD-01 演示**（`index.html`）：原有径向滑动轴承的示意二维视图和三维演示。该模块与滚动轴承 CAD 后端彼此独立。

**当前范围：**滚动轴承三维 CAD 可独立生成 STEP/STL；原版 RoBAS DWG/SQLite/CADImport 的二维 DXF 导出可在具备授权资源的 Windows 机器上测试。DGBGeometry 和 StampingCage 已提供来源明确的候选参数预填，**不是完整 Optimizer**。二维图纸与三维几何的最终一致性、原版 Eyeshot 实体等价和 Windows/AutoCAD 人工验收仍未完成；多 Agent 与 EXE 专业求解不在本工具当前范围。

## 滚动轴承：Windows 本地运行

前提：Node.js 20+；Miniforge/Micromamba/Conda；可创建 `environment-v2.yml` 中的 Python 3.11 + CadQuery 固定环境；需有本地浏览器。

```powershell
conda env create -f environment-v2.yml
conda activate bearing-cad-v2
npm ci
npm run build
python -m bearing_cad.api --port 8090 --static dist
```

如果 `bearing-cad-v2` 环境已经存在，则跳过首次 `conda env create`（必要时显式更新依赖，避免覆盖现有环境）。

然后访问 **http://127.0.0.1:8090/rolling.html**，选择轴承类型、构型和可选保持架，输入几何参数，点击“生成三维模型”。

- **金属质感**使用深色背景，突出套圈端面、滚动体和保持架。高光、车削纹理和色调仅用于展示，不代表实际倒角、表面粗糙度或材料牌号。
- **工程分色**使用浅色背景，便于检查零件位置。可切换立体、正视和侧视，点击“展开”放大工作区，按 Esc 返回。
- 剖切显示带剖面线的套圈和保持架，保留剖切侧的完整滚动体。套圈透明、爆炸距离、材质和零件显隐只影响预览。爆炸路径用于分辨零件，未校核实际拆装顺序。

三维预览需要 WebGL 2。生成成功后，支持 WebGL 2 的浏览器才会加载三维查看器和预览网格。在没有 WebGL 2 的环境中，仍可下载模型和使用已配置的二维出图功能。

成果区可下载 `bearing_assembly.step`、STL、`design_snapshot.json`、`artifact_manifest.json` 和 `geometry_quality.json`。

首次构建时 `npm ci` 和 Conda 依赖下载需要网络；**运行时默认不加载外部 CDN**，但是本地 CAD 服务必须持续运行。后端只监听 **127.0.0.1**，是单机演示程序，不是公网生产 API。

### 工程约束

页面预置的几何参数用于回归测试。厂家型号、工艺参数和生产公差需要独立确认。STEP 回读容差仅用于几何交换检查。

深沟球双半笼的 `width_mm` 控制上下外球冠顶点之间的轴向总宽，`board_thickness_mm` 控制连接板厚度和球兜外的最小轴向余料。增宽会增加球兜顶部材料，保留球兜净距和铆钉接合位置。该功能模型未模拟等厚冲压工艺。铆钉头直径必须大于孔径（杆径加两倍孔净距），轴承宽度必须能容纳钢球。

目前师兄 RoBAS Eyeshot 原版 STEP 实体未提供，因此新旧模型**不能宣称 1:1 几何等价**。只有旧版 C# 源码追踪以及当前 OCCT 七组基准证据。FreeCAD 独立软件打开的人工验收状态应以 `docs/migration/3d-mig-09b-freecad.md` 实际记录为准，不可把准备的脚本当成通过结果。

## RoBAS 原版二维图纸（可选 Windows 功能）

滚动轴承工作台新增独立“二维图纸 · RoBAS 模板”区域，沿用原 DWG 哑图、SQLite 变量表、`CADText.Text` 精确替换与 DXF 导出流程。此功能与现有三维 OCCT 工作流相互独立，**不依据三维模型重画二维轮廓**。

当前仓库已包含独立的 `bridge/cadimport` 桥接源码，沿用 RoBAS 原始 `CADImage`/`EntityType.Text`/`CADText.Text`/`CADtoDXF.SaveToFile` 链路。它只提交源码，不包含商业 DLL、DWG、SQLite 或字体；这些资源必须从原始完整项目或受授权的本机目录提供。真实 Windows 编译、DWG→DXF 冒烟和第三方 CAD 打开仍需现场执行，故**不能宣称已通过 12 张图纸端到端验收**。

二维预览由 `ezdxf` 将最终交付的 DXF 渲染为 SVG。通常每套图纸含总装、外圈、内圈和保持架，NUP 另含第 5 张挡圈图。安装 `requirements-cad.txt` 时会同时安装 SVG 渲染所需的 Pillow。NU、NJ、NF、NUP 在 CADImport 导出后还会整理已核对的模板标注层并回读检查，详见 [圆柱滚子模板说明](docs/robas-local-deployment.md#圆柱滚子标注图层)。

桥接验收通过后，在原有命令后增加两个本地参数：

```powershell
python -m bearing_cad.api --port 8090 --static dist `
  --robas-resources "D:\\RoBAS_Resources" `
  --cadimport-bridge "D:\\Bridge\\CadImportBridge.exe"
```

Windows 部署顺序：

```powershell
.\scripts\check_robas_environment.ps1 `
  -ResourcesPath "D:\\RoBAS_Resources" `
  -CadImportDllPath "D:\\licensed\\CADImport.dll"
.\scripts\build_cadimport_bridge.ps1 `
  -CadImportDllPath "D:\\licensed\\CADImport.dll"
.\scripts\start_bearing_cad_with_robas.ps1 `
  -ResourcesPath "D:\\RoBAS_Resources" `
  -CadImportBridgePath ".\\bridge\\cadimport\\bin\\Release\\CadImportBridge.exe"
```

预检报告写入 `artifacts/cadimport/environment_report.json`。它会记录资源、SQLite 完整性和变量表结构、DWG 签名与 SHA-256、系数 CSV、SHX/字体文件、CADImport 程序集版本以及具体失败原因。桥接 `doctor` 命令还会检查 CADImport 程序集、CLR 和进程架构。预检通过只表示环境具备尝试出图的条件；必须继续执行真实 DWG `inspect`、单变量替换、DXF `ezdxf` 审计，并由工程人员在 AutoCAD/QCAD/FreeCAD 中打开确认。

未配置上述环境时，工作台二维按钮会显示不可用，已有三维 STEP/STL 建模和下载功能正常。配置完成后二维工作台使用相同的`bearing-cad.request.v1`参数，输入型号、精度和直径系列并调用原版 DWG 模板替换，结果下载总图、外圈、内圈、保持架四张 DXF。原版 RoBAS 特有的沟道、挡边和保持架参数若不在现有 CAD 参数合同中，需要由原版计算逻辑或显式设计上下文提供；不猜测缺失值。圆柱滚子 N 型模板是原始代码中明确组合的版本；NU/NJ/NF/NUP 的模板组合属于待 AutoCAD 人工确认的候选（NUP 另含活动挡圈图）。输出属于原版模板文字替换结果，不代表重新建立的二维参数化几何。

开发者也可使用独立命令行 `python -m bearing_cad.drawing_cli --request design_and_drawing.json --resources ... --bridge ... --out ...` 生成并核验 DXF。

## 测试与验收

在 CadQuery 环境下运行：

```powershell
python -m unittest discover -s tests_v2 -p "test_*.py" -v
python -m bearing_cad.migration_baseline --output build/migration-07a
npm run test:unit:js
```

**真实网页与 CAD 内核端到端**（需已执行 `npm ci`、`npm run build`，并安装 Playwright Chromium）：

```powershell
npx playwright install chromium
npx playwright test --config playwright.rolling.real.config.js
```

最后的脚本自动启动真实本地 Python API，并在浏览器中运行：深沟球双半笼 26 实例、圆柱 NUP 有笼 15 实例、角接触球有笼 14 实例、STEP 下载及错误清理。该测试需要空闲 8090 端口。

使用 FreeCAD 独立打开 `build/migration-07a/bundles/<artifact_key>/bearing_assembly.step` 的步骤，见 [FreeCAD 人工验收说明](docs/migration/3d-mig-09b-freecad.md)。**软件 GUI 人工核查不能由 GitHub CI 自动模拟。**

## 滑动轴承 CAD-01 演示（保留既有工作流）

```powershell
npm ci
npm run dev
```

根据 Vite 终端输出打开开发服务器，或运行 `npm run preview` 预览构建后的 `index.html`。它保留二维 SVG/DXF 示意、Three.js 三维查看及原 CAD-01 示例生成器。原有滑动轴承模块的演示 STEP 可能使用固定参数，不应误认为实时按网页参数重建。

## 版本、模块与交付记录

- 原始 CAD-01 工作台不被 3D-MIG 阶段改写。
- 三类滚动轴承及详细保持架迁移：3D-MIG-01～05。
- STEP 几何质量/装配变换：3D-MIG-06、08A。
- RoBAS 源码对照/七组现有模型基线：3D-MIG-07A；缺失原版 Eyeshot 实体的 07B 保持未验证。
- 真实浏览器-CAD 服务联调与交付候选：3D-MIG-09A～C。
- 多 Agent 集成（原 PR10）暂停；RoBAS 原版二维模板 DXF 导出已有可测试流程，但仍处于工程审图/一致性人工验收阶段。

具体发行验收状态与限制请查阅 [3D-MIG-09 交付说明](docs/migration/3d-mig-09-release.md)。
