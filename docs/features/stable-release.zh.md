# 稳定源码与 ZIP 发布

[English](stable-release.md)

开发仓承载持续开发及其私有历史。每次稳定发布固定一个已审查的源码提交和一个明确审查过的发布工具提交。导出流程创建独立源码历史，使用发布版本，保留许可证和当前中英文产品文档，并将两个仓库之间的来源对应关系写入导出目录之外的私有记录。

## 准备候选版本

使用 Node 24 和 package.json 指定的 pnpm 版本。导出前完成开发仓检查。输出目录必须为开发仓之外的新绝对路径。审计工作目录保持私有，原有 Session 样本保持逐字节一致。

```powershell
pnpm run export:stable C:/Miku/release/source --source-ref <reviewed-source-commit> --tooling-ref <reviewed-tooling-commit>
```

审查导出清单、不含原文的隐私检查结果及合成回放覆盖。真实提交署名经过本人确认后才能用于公开提交。公开样本有独立的不可变哈希清单，开发仓继续检查原有 Session 代次。

在导出提交的干净克隆中执行 `pnpm install --frozen-lockfile`，再执行 `pnpm run typecheck`、`pnpm run lint`、`pnpm test`、`pnpm run test:console`、`pnpm run test:replay`、`pnpm run check` 及 CI 中的 Python 服务检查。运行公开内容扫描器，并在发布前裁决全部命中。报告和绑定具体内容的放行记录存放在源码目录之外。

```powershell
pnpm run scan:public C:/Miku/release/source C:/Miku/private-audit/source-scan.json C:/Miku/private-audit/approvals.json
```

首次检查时省略最后一个参数。编码附件和未知二进制内容进入显式审查。另行使用固定版本 Gitleaks 检查凭据、解码内容和压缩包。

## 构建下载文件

```powershell
pnpm run build
pnpm run package:release C:/Miku/release/miku-bot-1.2.0-win-x64.zip
pnpm run test:install C:/Miku/release/miku-bot-1.2.0-win-x64.zip
```

ZIP 从稳定仓提交的干净已跟踪工作树构建，打包要求清单中的提交号和版本与源码一致。文件清单必须与构建清单及允许交付路径一致。打包检查拒绝额外文件、不安全的压缩包路径及链接文件。ZIP 附带 SHA-256 文件。源码提交或 ZIP 改变后，重新执行相应检查。

## 在 Windows 安装 ZIP

安装 Node 24 和固定版本的 pnpm，将 ZIP 解压到新建的 `C:/Miku/runtime/app` 目录，然后安装生产依赖。

```powershell
pnpm --dir C:/Miku/runtime/app install --prod --frozen-lockfile
```

在本地终端私下设置 `MIKU_GATEWAY_KEY`，用下载文件内的工具生成配置。

```powershell
node C:/Miku/runtime/app/configure.mjs C:/Miku/runtime https://your-provider.example/v1
$env:MIKU_CONFIG_FILE = 'C:/Miku/runtime/config/controller.json'
node C:/Miku/runtime/app/main.mjs
```

配置工具要求配置及凭据文件尚未存在。生成的配置、凭据和数据库保存在本机运行目录。可选 Python 服务及模型资源按各自文档另行准备。

## 发布条件

私有审计报告记录准确的源码及工具提交、工具版本、检查过的引用和托管对象、命中裁决、覆盖缺口、稳定仓提交、标签和 ZIP 哈希。发布要求已确认敏感信息为零、未裁决命中和未检查公开对象为零，干净源码构建通过，最终 ZIP 使用模拟网关完成安装验收。即将公开的托管日志、评论和附件也须纳入审查。

导出命令使用 package.json 中经过校验的稳定版本号创建独立源码仓。后续更新时，将已审查的导出文件树应用到稳定仓的干净克隆，建立新提交并重新通过各项检查。后续稳定更新沿稳定仓自身历史追加。开发仓到稳定仓的对应关系保存在私有记录中，每次更新重新审查。本地验证覆盖安装及模拟行为，真实模型和 QQ 投递验收需要各自证据。
