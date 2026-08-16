# u2netp.onnx

`u2netp.onnx` is downloaded from the rembg model release:

- Source: https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx
- SHA-256: `309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8`
- Architecture and original weights: https://github.com/xuebinqin/U-2-Net
- License: Apache License 2.0

The model is used for local, in-browser foreground segmentation. It does not upload an image during inference.

# MobileSAM quantized ONNX

`mobile_sam.encoder.quant.onnx` and `mobile_sam.decoder.quant.onnx` are from the
pre-exported MobileSAM bundle used by AnyLabeling:

- Source: https://huggingface.co/vietanhdev/segment-anything-onnx-models/blob/main/mobile_sam_20230629_quant.zip
- Encoder SHA-256: `e4220ae166e841ebc6159a69b5b762b635af95ed758c86663a978bef80bcea62`
- Decoder SHA-256: `5603a9bfb6ecafa63b612f9c7573b7af8d8959a7a2c97702982ba8416411582e`
- Architecture and original weights: https://github.com/ChaoningZhang/MobileSAM
- License: Apache License 2.0

The models use a user-drawn rectangle to segment the selected product locally in the browser.
