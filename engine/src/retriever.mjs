// retriever.mjs — 检索器接口（为未来混合检索预留；本轮只实现 BM25，不引入向量库/Embedding 服务）
import { buildIndex, search } from './retrieve.mjs';
import { getContext } from './context.mjs';

/** BM25Retriever：零依赖关键词检索 + 时间新鲜度排序（现有行为）。 */
export class BM25Retriever {
  constructor() {
    this.name = 'bm25';
    this.kind = 'keyword';
  }

  search({ rootDir, query, topK = 20, filter = null, now } = {}) {
    const index = buildIndex({ rootDir, now, filter });
    return search({ index, query, topK });
  }

  context({ rootDir, task, budget, filter = null, now } = {}) {
    return getContext({ rootDir, task, budget, filter, now });
  }
}

/**
 * 创建检索器。当前仅支持 'bm25'；将来接可选语义检索时在这里组合（BM25 与语义结果融合），
 * 不改变 MCP 工具合同与返回 schema。
 */
export function createRetriever(kind = 'bm25') {
  if (kind === 'bm25') return new BM25Retriever();
  throw new Error(`不支持的检索器：${kind}（本轮只实现 bm25；语义检索为预留接口）`);
}

export { buildIndex, search, getContext };
