import { describe, expect, it } from 'vitest'
import { nativeProjectRootPath, normalizeNativeProjectPath } from './native-session-path'

describe('native session project paths', () => {
  it('drops the verbatim prefix and the trailing separator', () => {
    expect(nativeProjectRootPath('\\\\?\\E:\\work\\app\\')).toBe('E:\\work\\app')
    expect(nativeProjectRootPath('\\\\?\\UNC\\server\\share\\app')).toBe('\\\\server\\share\\app')
    expect(nativeProjectRootPath('E:\\work\\app')).toBe('E:\\work\\app')
  })

  it('reads the /E:/project form Antigravity records for desktop sessions', () => {
    expect(nativeProjectRootPath('/E:/test-多agent')).toBe('E:\\test-多agent')
    expect(normalizeNativeProjectPath('/E:/Test-多agent')).toBe(
      normalizeNativeProjectPath('E:\\test-多agent'),
    )
    expect(normalizeNativeProjectPath('\\\\?\\E:\\test-多agent')).toBe(
      normalizeNativeProjectPath('E:\\test-多agent'),
    )
  })

  it('decodes percent-encoded URI paths reported by agy session/list on Windows', () => {
    expect(nativeProjectRootPath('/e%3A/1test-%E5%A4%9Aagent')).toBe('e:\\1test-多agent')
    expect(normalizeNativeProjectPath('/e%3A/1test-%E5%A4%9Aagent')).toBe(
      normalizeNativeProjectPath('E:\\1test-多agent'),
    )
    expect(nativeProjectRootPath('/e%3A/A%20%E5%8F%8D%E9%87%8D%E5%8A%9B%E4%B8%BB%E8%B0%83%E8%AF%95')).toBe(
      'e:\\A 反重力主调试',
    )
    expect(nativeProjectRootPath('/E:/test-%E5%A4%9Aagent')).toBe('E:\\test-多agent')
    expect(nativeProjectRootPath('file:///e%3A/1test-%E5%A4%9Aagent/')).toBe('e:\\1test-多agent')
  })

  it('keeps posix paths untouched', () => {
    expect(nativeProjectRootPath('/home/me/app/')).toBe('/home/me/app')
    expect(nativeProjectRootPath('/')).toBe('/')
  })
})
