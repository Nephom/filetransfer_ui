/**
 * Lazy JSON Parser Utility
 * 
 * 解決 Issue #273: JSON Parser 繞過安全問題
 * 
 * 問題：express.json() 在 auth middleware 之前執行，
 *      導致未認證請求也能解析 body，造成 DoS 風險。
 * 
 * 解決方案：創建延遲解析工具，只在需要的路由中手動調用。
 */

/**
 * 延遲 JSON 解析中間件
 * 
 * @param {Object} options - 配置選項
 * @param {string} options.limit - 最大 body 大小（默認 '1mb'）
 * @param {string} options.type - Content-Type（默認 'application/json'）
 * @returns {Function} Express middleware
 * 
 * @example
 * app.post('/api/endpoint', lazyJsonParser(), (req, res) => {
 *   // req.body 已被解析
 *   res.json({ success: true });
 * });
 */
export function lazyJsonParser(options = {}) {
  const {
    limit = '1mb',
    type = 'application/json'
  } = options;

  return async (req, res, next) => {
    // 檢查 Content-Type
    const contentType = req.headers['content-type'];
    if (!contentType || !contentType.includes(type)) {
      // 如果不是 JSON 請求，跳過解析
      return next();
    }

    // 檢查 body 是否已經被解析
    if (req.body !== undefined) {
      return next();
    }

    try {
      // 讀取原始 body
      const chunks = [];
      let size = 0;
      const maxSize = parseSize(limit);

      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxSize) {
          return res.status(413).json({
            success: false,
            error: `Payload too large: ${size} bytes (max: ${maxSize} bytes)`
          });
        }
        chunks.push(chunk);
      }

      const rawBody = Buffer.concat(chunks).toString('utf8');

      // 解析 JSON
      req.body = safeJsonParse(rawBody, { limit });

      next();
    } catch (error) {
      if (error.message.includes('Invalid JSON')) {
        return res.status(400).json({
          success: false,
          error: error.message
        });
      }
      next(error);
    }
  };
}

/**
 * 解析大小字符串為字節數
 * 
 * @param {string} size - 大小字符串（如 '1mb', '500kb'）
 * @returns {number} 字節數
 * @private
 */
function parseSize(size) {
  if (typeof size === 'number') {
    return size;
  }

  const match = size.toString().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/);
  if (!match) {
    throw new Error(`Invalid size format: ${size}`);
  }

  const value = parseFloat(match[1]);
  const unit = match[2] || 'b';
  
  const units = {
    'b': 1,
    'kb': 1024,
    'mb': 1024 * 1024,
    'gb': 1024 * 1024 * 1024
  };

  return Math.floor(value * units[unit]);
}

/**
 * 安全的 JSON 解析函數（用於手動解析）
 * 
 * @param {string} rawBody - 原始 JSON 字符串
 * @param {Object} options - 配置選項
 * @param {string} options.limit - 最大大小（默認 '1mb'）
 * @returns {Object} 解析後的對象
 * @throws {Error} 如果解析失敗
 * 
 * @example
 * const data = safeJsonParse(rawBody, { limit: '1mb' });
 */
export function safeJsonParse(rawBody, options = {}) {
  const { limit = '1mb' } = options;

  if (!rawBody || rawBody.trim() === '') {
    return {};
  }

  // 檢查大小
  const size = Buffer.byteLength(rawBody, 'utf8');
  const maxSize = parseSize(limit);
  
  if (size > maxSize) {
    throw new Error(`Payload too large: ${size} bytes (max: ${maxSize} bytes)`);
  }

  try {
    return JSON.parse(rawBody);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid JSON: ${error.message}`);
    }
    throw error;
  }
}

export default {
  lazyJsonParser,
  safeJsonParse
};