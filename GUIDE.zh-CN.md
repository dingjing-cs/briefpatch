# BriefPatch · 从 Gemini 的方案到可检查的补丁

软件把你选中的文字交给本地 Codex CLI，在临时 Git 副本里运行。你决定哪些改动值得保留、哪些回复带回 Gemini。

## 先跑离线示例

安装 Git 和 Python 3.9 以上版本，在终端执行以下命令。

```sh
git clone https://github.com/dingjing-cs/briefpatch.git
cd briefpatch
python relay.py --demo
```

打开[本机工作台](http://127.0.0.1:47291/)，输入终端显示的临时配对密钥。点击 **Run example**，切到 **Changes** 查看 Git 实际生成的补丁。示例使用预设的修改，不调用模型，不消耗额度。按 Ctrl+C 停止服务。

## 接入真实项目

确认本机已安装并登录 Codex CLI。将命令中的目录换成你信任的 Git 项目根目录。

```powershell
python relay.py --repo "D:\work\example" --allow-patch
```

仅需审查时，去掉 `--allow-patch`。启动后用新的配对密钥连接。

1. **传入方案。** 桌面客户端可以复制文字到左栏。网页版可在 Chrome 的扩展管理页开启开发者模式，点「加载已解压的扩展程序」，选择包含 manifest.json 的项目根目录。在 Gemini 网页选中方案，右键选择 **Review in BriefPatch**。
2. **明确任务。** 核对项目和提交号，删掉不需要发给 Codex 的内容。选 **Review only** 只读审查，或 **Generate a patch** 生成补丁。点击 **Send to Codex** 才会启动。
3. **审查结果。** 右侧查看回复或改动，编辑回复后点击 **Copy reply for Gemini**，自行粘贴回聊天窗口。点击 **Save patch** 下载补丁。下一次运行会替换当前结果。
4. **应用改动。** 在对应提交的干净项目中检查补丁全文。先执行 `git apply --check 补丁路径`，确实需要时再执行 `git apply 补丁路径`。下一轮只会看到已提交的版本。

临时副本只包含当前提交，未提交的文件、外部依赖和子模块内容不会带过去。真实运行会消耗 Codex 额度，模型可能读取并向提供商发送仓库内容。仅使用可信且不含密钥的项目。请勿转发本机端口或分享配对密钥。所有已连接页面共用最近一次结果，重启服务会更换密钥。详见[运行限制和测试方式](README.md#protocol-and-limits)。
