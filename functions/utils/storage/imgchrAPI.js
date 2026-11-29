/**
 * 路过图床（IMGCHR）上传 API 封装
 *
 * 接口：POST https://imgchr.com/api/user/upload（multipart/form-data）
 * 必填：key、source；可选：album_id、title、description、format
 *
 * 仅使用 Fetch/Web API，适配 Cloudflare Pages Functions、Workers 与 Node 运行时。
 * 响应结构在不同 Chevereto 版本/站点间存在差异，这里做多路径兼容：
 * - { status_code: 200, success: { image: { url } }, image: { url } }
 * - { data: { url } }
 * - 纯 URL 文本
 */

export const DEFAULT_IMGCHR_API_URL = 'https://imgchr.com/api/user/upload';

const MAX_ERROR_SNIPPET = 300;
const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|bmp|avif|svg|heic|heif|tiff?|ico)(?:$|[?#])/i;

/**
 * 判断上传内容是否为图片（路过图床只接受图片）
 * 部分客户端不发送 MIME，因此同时用文件名后缀兜底
 * @param {string} fileType
 * @param {string} fileName
 * @returns {boolean}
 */
export function isImgchrImageInput(fileType = '', fileName = '') {
    const type = String(fileType || '').toLowerCase();
    if (type.startsWith('image/')) return true;
    return IMAGE_EXT_RE.test(String(fileName || ''));
}

export class ImgchrAPI {
    /**
     * @param {Object} config
     * @param {string} [config.apiUrl] 上传接口地址，默认路过图床官方地址
     * @param {string} config.apiKey 用户专属 API 密钥
     * @param {string|number} [config.albumId] 目标相册 ID
     */
    constructor(config = {}) {
        const apiUrl = String(config.apiUrl || DEFAULT_IMGCHR_API_URL).trim();
        this.apiUrl = toHttpUrl(apiUrl);
        if (!this.apiUrl) {
            throw new Error('IMGCHR apiUrl must be a valid http(s) URL');
        }

        this.apiKey = String(config.apiKey || '').trim();
        this.albumId = toText(config.albumId);
    }

    /**
     * 上传单个图片文件
     * @param {File|Blob} file 前端上传的文件
     * @param {Object} [options]
     * @param {string} [options.fileName] 传给图床的文件名
     * @returns {Promise<{url: string}>}
     */
    async uploadFile(file, options = {}) {
        if (!this.apiKey) {
            throw new Error('IMGCHR apiKey is required');
        }
        if (!file) {
            throw new Error('IMGCHR upload requires a file');
        }

        const { uploadFile, fileName: uploadFileName } = createNamedFile(file, options.fileName);
        const form = new FormData();
        form.append('key', this.apiKey);
        form.append('source', uploadFile, uploadFileName);
        form.append('format', 'json');
        if (this.albumId) {
            // 不同 Chevereto 版本/站点对相册参数命名不一致，两者都带上以兼容
            form.append('album_id', this.albumId);
            form.append('album', this.albumId);
        }

        let response;
        try {
            response = await fetch(this.apiUrl, {
                method: 'POST',
                body: form,
            });
        } catch (error) {
            throw new Error(`IMGCHR request failed: ${redactSensitive(error?.message || error, this.apiKey)}`);
        }

        const bodyText = await response.text();
        return parseImgchrResponse(bodyText, {
            status: response.status,
            ok: response.ok,
            apiKey: this.apiKey,
        });
    }
}

/**
 * 解析 IMGCHR 响应体
 * 导出以便单独做解析逻辑测试（响应结构在不同 Chevereto 版本间存在差异）
 * @param {string} bodyText 原始响应文本
 * @param {Object} [context]
 * @param {number} [context.status] HTTP 状态码
 * @param {boolean} [context.ok] HTTP 是否成功
 * @param {string} [context.apiKey] 用于错误信息脱敏
 * @returns {{url: string}}
 */
export function parseImgchrResponse(bodyText, context = {}) {
    const rawText = typeof bodyText === 'string' ? bodyText : String(bodyText ?? '');
    const text = rawText.trim();
    const apiKey = context.apiKey || '';
    const status = Number(context.status) || 0;
    const httpOk = context.ok === undefined
        ? (status === 0 || (status >= 200 && status < 300))
        : context.ok !== false;

    let payload = null;
    if (text) {
        try {
            payload = JSON.parse(text);
        } catch {
            payload = null;
        }
    }

    // 部分站点在 format 未生效时会直接返回纯文本直链
    if (payload === null) {
        const directUrl = httpOk ? toHttpUrl(text) : '';
        if (directUrl) {
            return { url: directUrl };
        }

        throw new Error(`IMGCHR returned a non-JSON response (HTTP ${status || 'unknown'}): ${safeSnippet(text, apiKey)}`);
    }

    const errorMessage = extractErrorMessage(payload);
    const statusCode = Number(payload?.status_code ?? payload?.code ?? 0);
    const imageUrl = extractUrl(payload);
    const failed = !httpOk
        || statusCode >= 400
        || payload?.success === false
        || Boolean(payload?.error);

    if (failed) {
        const detail = errorMessage || safeSnippet(text, apiKey);
        throw new Error(`IMGCHR upload failed (HTTP ${status || statusCode || 'unknown'}): ${redactSensitive(detail, apiKey)}`);
    }

    if (!imageUrl) {
        throw new Error(`IMGCHR response missing image URL: ${safeSnippet(text, apiKey)}`);
    }

    return { url: imageUrl };
}

/**
 * 规范化 http(s) 地址，非法或非 http(s) 时返回空字符串
 * @param {*} value
 * @returns {string}
 */
export function toHttpUrl(value) {
    const text = toText(value);
    if (!text) return '';

    try {
        const url = new URL(text);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            return '';
        }
        return url.toString();
    } catch {
        return '';
    }
}

/* ==================== 内部工具函数 ==================== */

/**
 * 规范化 IMGCHR 渠道配置：校验地址、清理空白，并确保环境变量渠道的凭据不落库
 * @param {Array} channels
 * @returns {Array}
 */
export function normalizeImgchrChannels(channels = []) {
    for (const channel of channels) {
        channel.albumId = toText(channel.albumId);

        if (channel.savePath === 'environment variable') {
            // 环境变量渠道的密钥与接口地址只来自环境变量，避免把密钥写进数据库；
            // 这里也不校验它们，否则环境变量写错会阻塞整个上传设置的保存
            delete channel.apiKey;
            delete channel.apiUrl;
            continue;
        }

        channel.apiUrl = String(channel.apiUrl || '').trim() || DEFAULT_IMGCHR_API_URL;
        if (!toHttpUrl(channel.apiUrl)) {
            throw new Error('Invalid IMGCHR apiUrl: only http(s) URLs are supported');
        }

        channel.apiKey = String(channel.apiKey || '').trim();
        if (!channel.apiKey) {
            throw new Error('Invalid IMGCHR channel: apiKey is required');
        }
    }

    return channels;
}

// 优先取图片直链，其次取第一个可用地址，避免把详情页当成图片地址
function extractUrl(payload) {
    const candidates = [
        payload?.data?.url,
        payload?.data?.image?.url,
        payload?.data?.display_url,
        payload?.data?.link,
        payload?.image?.url,
        payload?.image?.display_url,
        payload?.image?.link,
        payload?.success?.image?.url,
        payload?.success?.image?.display_url,
        payload?.success?.url,
        payload?.success?.display_url,
        payload?.url,
        payload?.display_url,
        payload?.link,
        payload?.src,
        Array.isArray(payload?.data?.images) ? payload.data.images[0]?.url : null,
        Array.isArray(payload?.images) ? payload.images[0]?.url : null,
    ]
        .map(value => toHttpUrl(value))
        .filter(Boolean);

    if (candidates.length === 0) {
        return '';
    }

    return candidates.find(url => IMAGE_EXT_RE.test(url)) || candidates[0];
}

function extractErrorMessage(payload) {
    return firstText([
        payload?.error?.message,
        payload?.error?.msg,
        typeof payload?.error === 'string' ? payload.error : '',
        payload?.status_txt,
        payload?.data?.message,
        payload?.message,
        payload?.success?.message,
    ]);
}

function firstText(values) {
    for (const value of values) {
        const text = toText(value);
        if (text) return text;
    }
    return '';
}

function toText(value) {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return '';
}

// 图床侧文件名：去掉目录与危险字符，避免 multipart 头被破坏
function createNamedFile(file, fileName) {
    const safeName = sanitizeUploadFileName(fileName || file?.name || 'image');

    if (typeof File === 'function') {
        return {
            uploadFile: new File([file], safeName, { type: file?.type || 'application/octet-stream' }),
            fileName: safeName,
        };
    }

    return { uploadFile: file, fileName: safeName };
}

function sanitizeUploadFileName(value) {
    const base = String(value || '').split(/[\\/]/).pop() || 'image';
    const cleaned = base.replace(/[\r\n"\\/:*?<>|]+/g, '_').trim();
    return cleaned || 'image';
}

function safeSnippet(text, apiKey) {
    return truncate(redactSensitive(text, apiKey), MAX_ERROR_SNIPPET);
}

function truncate(text, maxLength) {
    const value = String(text ?? '');
    if (value.length <= maxLength) return value;
    return `${value.slice(0, maxLength)}…`;
}

function redactSensitive(value, secret) {
    const text = String(value ?? '');
    if (!secret) return text;
    return text.split(secret).join('[redacted]');
}
