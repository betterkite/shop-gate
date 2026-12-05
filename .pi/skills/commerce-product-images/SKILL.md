---
name: commerce-product-images
description: Prepare a product image generation or revision plan for explicit user confirmation.
---

# 商品图生成与修改

用户明确要求出图或改图时，先核对图位、用途、尺寸要求，以及商品原图中必须保留的部件、文字和颜色。只有评图、构图咨询或撰写提示词的请求，用文字答复。

使用 prepare_product_image 的 sources 查找本人已授权的素材。用户指定原图时引用对应 referenceIds，修改已有成品时使用该版本的 parentId。依据[商品图验收清单](references/review.md)编写 instructions，返回工具实际给出的 confirmationUrl，让用户核对 Prompt、素材与报价并确认。没有回执时请说明任务状态。

下载成品后可用 scripts/file_digest.py 计算本地文件 SHA-256 以核对交付版本，再逐项对照原图。
