#!/usr/bin/env python3
"""本地中文 embedding 服务，兼容 MemoryRAGBaseline 的 /embeddings 接口。"""

import os

from fastembed import TextEmbedding
from flask import Flask, jsonify, request


MODEL_NAME = os.environ.get("LOCAL_EMBEDDING_MODEL", "BAAI/bge-small-zh-v1.5")
PORT = int(os.environ.get("LOCAL_EMBEDDING_PORT", "18010"))

app = Flask(__name__)
embedder = TextEmbedding(model_name=MODEL_NAME)


@app.get("/health")
def health():
    return jsonify({"ok": True, "model": MODEL_NAME})


@app.post("/v1/embeddings")
def embeddings():
    payload = request.get_json(force=True, silent=False)
    raw_input = payload.get("input", "")
    inputs = [raw_input] if isinstance(raw_input, str) else list(raw_input)
    vectors = [vector.tolist() for vector in embedder.embed(inputs)]
    return jsonify({
        "object": "list",
        "model": payload.get("model") or MODEL_NAME,
        "data": [
            {"object": "embedding", "index": index, "embedding": vector}
            for index, vector in enumerate(vectors)
        ],
        "usage": {"prompt_tokens": 0, "total_tokens": 0},
    })


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=PORT, threaded=False, debug=False)
