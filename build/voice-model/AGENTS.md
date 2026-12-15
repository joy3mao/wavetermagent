# build/voice-model/

> L2 | 父级 [AGENTS.md](../AGENTS.md)

- `model.json` 固定模型版本、文件大小和 SHA-256。
- `prepare.cjs` 在打包时下载缺失文件并校验。开发版可先运行 `node build/voice-model/prepare.cjs`。
- `model.int8.onnx` 是 SenseVoiceSmall INT8 权重。权重由构建流程准备。
- `tokens.txt` 是对应的解码词表。
- `LICENSE.*` 和 `THIRD_PARTY.*` 随应用分发。

Electron Builder 将校验过的模型放入 `voice/models/`。主进程首次启动时将模型安装到数据目录。[模型来源](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tree/6a65851692da9706cbddfac66ea9b96ebb1dee21)

[PROTOCOL]: Update this header on change, then check AGENTS.md
