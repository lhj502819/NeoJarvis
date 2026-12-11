import { describe, it, expect } from 'vitest'
import { extractImageUrls, downloadChatImages, MAX_IMAGES } from '../../agent/events/sources/jdsme-images.js'

/** 京ME 回调报文形状参考:payload.event 是 chat_message 的 event,图片在 body 的富文本里。 */
function payloadWith(elements: any[], extra: any = {}) {
  return { eventType: 'chat_message', event: { body: { ...extra, param: { extraInfo: { richInfo: { elements } } } } } }
}

const JD_URL = 'https://img14.360buyimg.com/pop/jfs/t1/12345.png'

describe('extractImageUrls(京ME 图片提取)', () => {
  it('从 richInfo.elements 取 img/image 类型,只认京东域名与图片后缀', () => {
    const urls = extractImageUrls(payloadWith([
      { type: 'img', url: JD_URL },
      { type: 'image', url: 'https://img.jd.com/a/b.jpg' },
      { type: 'text', url: 'https://img.jd.com/not-image.png' },
      { type: 'img', url: 'https://evil.example.com/x.png' },   // 非京东域名
      { type: 'img', url: 'https://img.jd.com/x.exe' },          // 非图片后缀
    ]))
    expect(urls).toEqual([JD_URL, 'https://img.jd.com/a/b.jpg'])
  })

  it('也认 body.elements / body.images 两个挂载位置,并去重', () => {
    const payload: any = { eventType: 'chat_message', event: { body: { body: { elements: [{ type: 'img', url: JD_URL }] }, images: [{ type: 'img', url: JD_URL }] } } }
    expect(extractImageUrls(payload)).toEqual([JD_URL])
  })

  it('数量上限', () => {
    const many = Array.from({ length: MAX_IMAGES + 5 }, (_, i) => ({ type: 'img', url: `https://img.jd.com/p${i}.png` }))
    expect(extractImageUrls(payloadWith(many))).toHaveLength(MAX_IMAGES)
  })

  it('没有图片 → 空数组', () => {
    expect(extractImageUrls(payloadWith([]))).toEqual([])
    expect(extractImageUrls({})).toEqual([])
  })
})

describe('downloadChatImages(下载成 base64)', () => {
  it('成功转 ChatImage;单张失败跳过不影响其它', async () => {
    const fetchImpl = (async (url: string) => {
      if (String(url).includes('bad')) return { ok: false, arrayBuffer: async () => new ArrayBuffer(0) } as any
      return { ok: true, arrayBuffer: async () => Buffer.from('PNGDATA') } as any
    }) as unknown as typeof fetch

    const out = await downloadChatImages([JD_URL, 'https://img.jd.com/bad.png'], fetchImpl)
    expect(out).toHaveLength(1)
    expect(out[0].mediaType).toBe('image/png')
    expect(Buffer.from(out[0].data, 'base64').toString()).toBe('PNGDATA')
  })
})
