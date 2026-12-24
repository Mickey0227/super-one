import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { EditorContent, useEditor, type Editor } from '@tiptap/react'
import { NodeViewWrapper, ReactNodeViewRenderer, type JSONContent } from '@tiptap/react'
import type { ImageAttachment } from '@superone/shared/agent-types'
import { validateTurnAttachments } from '@superone/shared/attachment-validation'
import { AttachmentChipPresenter } from '@superone/chat-view/presenters/AttachmentChip'
import { AttachmentNode } from './attachment-node'
import { downscaleImage, readAsBase64 } from './image-compress'
import { toMentionPath } from '../chat-input-utils'
import { ArrowUp, Loader2, Paperclip, Square, X } from 'lucide-react'
import { toast } from 'sonner'
import { IconButton } from '@superone/ui/components/ui/icon-button'
import type { BotSummary } from '@superone/shared/bot'
import { RoomMentionMembersProvider } from '@superone/chat-view/presenters/RoomMentionMembers'
import { UserSelectionChip } from '@superone/chat-view/presenters/UserSelectionChip'
import { ROOM_MESSAGE_MAX, type RoomMember, type RoomPostOptions } from '@superone/shared/bot-rooms'
import { isComposerPasteChip } from '@superone/shared/user-message-parts'
import { findMiniAppMentionMarkers } from '@superone/shared/miniapp-mention-marker'
import type { MentionKind, ReplyComment } from '@/stores/chat'
import { buildReplyCommentsText } from '@/stores/chat-store/helpers/reply-comments'
import { useAppStore } from '@/stores/app'
import { useMiniAppStore } from '@/stores/miniapp'
import { cachedEnvironmentMentionLabels, loadEnvironmentMentionCandidates } from '@/lib/environment-mention-catalog'
import { COMPOSER_EDITOR_ATTRIBUTES, createComposerBaseExtensions } from './chat-input/composerEditorConfig'
import { resolveComposerMentionAttrs } from './chat-input/resolveComposerMention'
import { segmentsText } from './chat-input/segments-text'
import { serializeComposerDocument } from './chat-input/serializeComposerDocument'
import { ChipSelection } from './chip-selection'
import { ComposerBox } from './ComposerBox'
import { EnvironmentMentionDecoration } from './mentions/environment-mention-decoration'
import { MentionNode } from './mentions/mention-node'
import { MentionPopup, type MentionPopupHandle } from './mentions/MentionPopup'
import { PasteChipNode } from './paste-chip-node'
import { SessionMentionDecoration, syncPortalMentionDismissed } from './mentions/session-mention-decoration'
import { mentionQueryAllowsSpaces, sessionProjectsOnHost } from './mentions/session-mention-query'
import { useMentionContext } from './mentions/use-mention-context'
import { DesktopUserBubblePorts } from '../transcript/user-bubble-ports'
import { requestReplyCommentEdit } from '../transcript/reply-comment-target'
import { ReplyCommentChips } from './ReplyCommentChips'
import { WebLinkDecoration } from './web-link-decoration'
import { plainTextToTiptapDoc, plainTextToTiptapParagraphContent } from '@/lib/composer/plain-text-to-tiptap-doc'
import { restorableDraftDoc } from './chat-input/restorable-draft-doc'
import { clearRoomDraft, getRoomDraft, setRoomDraft } from '@/stores/room-drafts'

export interface RoomComposerProps {
  members: RoomMember[]
  projectPath?: string
  enableAttachments?: boolean
  placeholder?: string
  bots?: BotSummary[]
  replying?: boolean
  autoFocusOnMount?: boolean
  onMounted?: () => void
  onSend: (text: string, options?: RoomPostOptions) => Promise<void>
  onStop: () => Promise<void> | void
  quotes?: string[]
  onRemoveQuoteAt?: (index: number) => void
  onClearQuotes?: () => void
  replyComments?: ReplyComment[]
  onRemoveReplyComment?: (id: string) => void
  onClearReplyComments?: () => void
  draftKey?: string
}

function editorHasDraftContent(editor: Editor) {
  let hasSpecialNode = false
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'mention' || node.type.name === 'pasteChip' || node.type.name === 'attachment') hasSpecialNode = true
  })
  return Boolean(editor.getText().trim()) || hasSpecialNode
}

function saveEditorDraft(key: string | undefined, editor: Editor, files: ImageAttachment[]) {
  if (!key || editor.isDestroyed) return
  if (!editorHasDraftContent(editor)) {
    clearRoomDraft(key)
    return
  }
  const docJson = editor.getJSON()
  const text = editor.getText()
  const attachments = files.length ? serializeComposerDocument(docJson, text, files).attachments : []
  setRoomDraft(key, { text, docJson, ...(attachments.length ? { attachments: [...new Set(attachments)] } : {}) })
}

export function RoomChatInput(props: RoomComposerProps) {
  return <RoomComposer key={props.draftKey} {...props} />
}

function RoomComposer({
  members,
  projectPath,
  enableAttachments = false,
  placeholder: projectPlaceholder,
  bots,
  replying = false,
  autoFocusOnMount = false,
  onMounted,
  onSend,
  onStop,
  quotes = [],
  onRemoveQuoteAt,
  onClearQuotes,
  replyComments = [],
  onRemoveReplyComment,
  onClearReplyComments,
  draftKey,
}: RoomComposerProps) {
  const { t } = useTranslation()
  const placeholder = projectPlaceholder ?? t('rooms.composerPlaceholder')
  const placeholderRef = useRef(placeholder)
  placeholderRef.current = placeholder
  const { projectPath: activeMentionProject } = useMentionContext()
  const mentionProject = projectPath ?? activeMentionProject
  const recentFolders = useAppStore((s) => s.recentFolders)
  const sessionProjectOptions = useMemo(
    () => sessionProjectsOnHost(recentFolders, mentionProject),
    [recentFolders, mentionProject],
  )
  const mentionProjectRef = useRef(mentionProject)
  mentionProjectRef.current = mentionProject
  useEffect(() => { void loadEnvironmentMentionCandidates(mentionProject) }, [mentionProject])

  const [draft, setDraft] = useState('')
  const [hasPasteChips, setHasPasteChips] = useState(false)
  const [mentionActive, setMentionActive] = useState(false)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(sending)
  sendingRef.current = sending
  const onSendRef = useRef(onSend)
  onSendRef.current = onSend
  const quotesRef = useRef(quotes)
  quotesRef.current = quotes
  const onClearQuotesRef = useRef(onClearQuotes)
  onClearQuotesRef.current = onClearQuotes
  const replyCommentsRef = useRef(replyComments)
  replyCommentsRef.current = replyComments
  const onClearReplyCommentsRef = useRef(onClearReplyComments)
  onClearReplyCommentsRef.current = onClearReplyComments
  const editorRef = useRef<Editor | null>(null)
  const mentionRef = useRef<MentionPopupHandle>(null)
  const mentionInfoRef = useRef<{ atPos: number; query: string } | null>(null)
  const mentionActiveRef = useRef(mentionActive)
  mentionActiveRef.current = mentionActive
  const mentionEmptyByAtRef = useRef<Map<number, string>>(new Map())
  const mentionDismissedAtRef = useRef<Set<number>>(new Set())
  const isRestoringDraftRef = useRef(false)

  const handleMentionSelect = useCallback(
    (value: string, action: 'navigate' | 'select', kindHint?: MentionKind, displayNameHint?: string) => {
      const info = mentionInfoRef.current
      const ed = editorRef.current
      if (!info || !ed) return

      if (action === 'navigate') {
        ed.chain()
          .focus()
          .deleteRange({ from: info.atPos + 1, to: info.atPos + 1 + info.query.length })
          .insertContentAt(info.atPos + 1, [{ type: 'text', text: value }])
          .run()
        mentionInfoRef.current = { atPos: info.atPos, query: value }
        mentionRef.current?.resetSelection?.()
        return
      }

      const { kind, value: mentionValue, displayName } = resolveComposerMentionAttrs(value, kindHint, displayNameHint)
      ed.chain()
        .focus()
        .deleteRange({ from: info.atPos, to: info.atPos + 1 + info.query.length })
        .insertContentAt(info.atPos, [
          { type: 'mention', attrs: { kind, value: mentionValue, displayName } },
        ])
        .run()

      setMentionActive(false)
      mentionInfoRef.current = null
      mentionEmptyByAtRef.current.clear()
      mentionDismissedAtRef.current.clear()
      syncPortalMentionDismissed(editorRef.current, mentionDismissedAtRef.current)
    },
    [],
  )

  const handleMentionClose = useCallback(() => {
    const dismissedAt = mentionInfoRef.current?.atPos
    if (dismissedAt !== undefined) mentionDismissedAtRef.current.add(dismissedAt)
    syncPortalMentionDismissed(editorRef.current, mentionDismissedAtRef.current)
    setMentionActive(false)
    mentionInfoRef.current = null
  }, [])

  const handleMentionResultState = useCallback((q: string, isEmpty: boolean) => {
    const info = mentionInfoRef.current
    if (!info || !q) return
    if (q !== info.query) return
    if (editorRef.current?.view.composing) return
    const map = mentionEmptyByAtRef.current
    const cur = map.get(info.atPos)
    if (isEmpty) {
      if (cur === undefined || q.length < cur.length) map.set(info.atPos, q)
    } else if (cur !== undefined) {
      map.delete(info.atPos)
    }
  }, [])

  const picker = useRef<HTMLInputElement>(null)
  const files = useRef<ImageAttachment[]>([])
  const processing = useRef(false)
  const [loadingFiles, setLoadingFiles] = useState(false)
  const roomAttachment = useMemo(() => AttachmentNode.extend({
    addNodeView() {
      return ReactNodeViewRenderer(({ node, deleteNode }) => {
        const { t } = useTranslation()
        const file = files.current.find(item => item.id === node.attrs.id)
        return <NodeViewWrapper as="span" contentEditable={false} data-attachment="" className="inline-flex items-center">
          {file && <AttachmentChipPresenter att={file} />}
          <button type="button" aria-label={t('common.delete')} onClick={deleteNode}><X className="size-3" /></button>
        </NodeViewWrapper>
      }, { as: 'span', className: 'mention-chip-wrapper' })
    },
  }), [])

  async function insertFiles(selected: File[]) {
    const ed = editorRef.current
    if (!ed || ed.isDestroyed || processing.current || sendingRef.current || !selected.length) return
    processing.current = true
    setLoadingFiles(true)
    try {
      const nodes: JSONContent[] = []
      const added: ImageAttachment[] = []
      for (const file of selected) {
        if (file.type.startsWith('image/') || file.type === 'application/pdf') {
          // Use the same encoder as buildChatImage without staging originals in an unrelated session.
          const attachment = file.type === 'application/pdf'
            ? { name: file.name, mimeType: file.type, base64: await readAsBase64(file) }
            : (await downscaleImage(file))?.attachment
          if (!attachment) throw new Error(file.name)
          const id = crypto.randomUUID()
          added.push({ ...attachment, id })
          nodes.push({ type: 'attachment', attrs: { id } })
        } else {
          const path = window.app.getPathForFile(file)
          if (!path) throw new Error(file.name)
          const directory = (await window.app.pathStat(path))?.isDirectory
          const value = toMentionPath(path, mentionProjectRef.current)
          nodes.push({ type: 'mention', attrs: {
            kind: directory ? 'directory' : 'file', value, displayName: file.name,
          } })
        }
      }
      if (ed.isDestroyed || editorRef.current !== ed) return
      const current = serializeComposerDocument(ed.getJSON(), ed.getText(), files.current)
      validateTurnAttachments([...current.attachments, ...added])
      files.current = [...files.current, ...added]
      ed.chain().focus().insertContent(nodes).run()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      processing.current = false
      setLoadingFiles(false)
    }
  }

  const send = useCallback(async () => {
    const ed = editorRef.current
    if (!ed || ed.isDestroyed || sendingRef.current || processing.current) return
    const sentDraft = draftKey ? getRoomDraft(draftKey) : null
    const { segments, mentions: editorMentions, attachments } = serializeComposerDocument(ed.getJSON(), ed.getText(), files.current)
    const trimmed = segmentsText(segments).trim()
    const currentQuotes = quotesRef.current
    const currentReplyComments = replyCommentsRef.current
    if (!trimmed && !attachments.length && currentQuotes.length === 0 && currentReplyComments.length === 0) return
    let quoteSuffix = ''
    if (currentQuotes.length === 1) {
      quoteSuffix = `\n\n<quote>\n${currentQuotes[0]}\n</quote>`
    } else if (currentQuotes.length > 1) {
      const inner = currentQuotes
        .map((q, i) => `<quote${i + 1}>\n${q}\n</quote${i + 1}>`)
        .join('\n')
      quoteSuffix = `\n\n<quote>\n${inner}\n</quote>`
    }
    const replyCommentText = buildReplyCommentsText(currentReplyComments)
    const replyCommentSuffix = replyCommentText ? `\n\n${replyCommentText}` : ''
    const suffix = `${quoteSuffix}${replyCommentSuffix}`
    const payload = trimmed ? `${trimmed}${suffix}` : suffix.trimStart()
    if (payload.length > ROOM_MESSAGE_MAX) {
      toast.error(t('rooms.messageTooLong', { max: ROOM_MESSAGE_MAX }))
      return
    }
    sendingRef.current = true
    setSending(true)
    try {
      const mentions = editorMentions.map((m) =>
        m.upToMessageId === undefined
          ? { kind: m.kind, value: m.value, displayName: m.displayName }
          : m,
      )
      await onSendRef.current(
        payload,
        attachments.length ? { mentions, attachments } : mentions.length ? { mentions } : undefined,
      )
      if (draftKey && getRoomDraft(draftKey) !== sentDraft) return
      if (draftKey) clearRoomDraft(draftKey)
      if (ed.isDestroyed || !ed.view.dom.isConnected) return
      onClearQuotesRef.current?.()
      onClearReplyCommentsRef.current?.()
      files.current = []
      ed.commands.clearContent(true)
      setDraft('')
      setHasPasteChips(false)
      setMentionActive(false)
      mentionInfoRef.current = null
      mentionEmptyByAtRef.current.clear()
      mentionDismissedAtRef.current.clear()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [draftKey, t])

  const handleKeyDownRef = useRef<(event: KeyboardEvent) => boolean>(() => false)
  handleKeyDownRef.current = (e: KeyboardEvent) => {
    if (e.isComposing) return false
    if (mentionInfoRef.current && mentionActiveRef.current) {
      const count = mentionRef.current?.getItemCount() ?? 0
      if (count > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          mentionRef.current?.moveSelection?.(1)
          return true
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          mentionRef.current?.moveSelection?.(-1)
          return true
        }
        if (e.key === 'Tab') {
          e.preventDefault()
          mentionRef.current?.confirmTab()
          return true
        }
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
          e.preventDefault()
          mentionRef.current?.confirmEnter()
          return true
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        const dismissedAt = mentionInfoRef.current?.atPos
        if (dismissedAt !== undefined) mentionDismissedAtRef.current.add(dismissedAt)
        syncPortalMentionDismissed(editorRef.current, mentionDismissedAtRef.current)
        setMentionActive(false)
        mentionInfoRef.current = null
        return true
      }
    }
    if (e.key === 'Enter' && (e.shiftKey || e.altKey)) {
      e.preventDefault()
      editorRef.current?.chain().setHardBreak().scrollIntoView().run()
      return true
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (!e.repeat) void send()
      return true
    }
    return false
  }

  const editor = useEditor({
    extensions: [
      ...createComposerBaseExtensions(() => placeholderRef.current),
      MentionNode,
      PasteChipNode,
      ...(enableAttachments ? [roomAttachment] : []),
      ChipSelection,
      SessionMentionDecoration.configure({ context: sessionProjectOptions }),
      EnvironmentMentionDecoration.configure({ context: null }),
      WebLinkDecoration,
    ],
    content: '',
    editorProps: {
      attributes: {
        ...COMPOSER_EDITOR_ATTRIBUTES,
        role: 'textbox',
        'aria-label': placeholder,
      },
      handleKeyDown: (_view, event) => handleKeyDownRef.current(event),
      handlePaste: (_view, event) => {
        if (enableAttachments && event.clipboardData?.files?.length) {
          event.preventDefault()
          void insertFiles(Array.from(event.clipboardData.files))
          return true
        }
        const html = event.clipboardData?.getData('text/html')
        if (html?.includes('data-pm-slice') && /data-(mention|paste-chip|attachment)/.test(html)) return false
        const plainText = event.clipboardData?.getData('text/plain')
        if (plainText) {
          const markers = findMiniAppMentionMarkers(plainText)
          if (markers.length > 0) {
            const installedAppIds = new Set(useMiniAppStore.getState().apps.map((a) => a.id))
            const content: { type: string; text?: string; attrs?: Record<string, unknown> }[] = []
            let cursor = 0
            for (const m of markers) {
              if (m.start > cursor) content.push({ type: 'text', text: plainText.slice(cursor, m.start) })
              if (installedAppIds.has(m.appId)) {
                content.push({ type: 'mention', attrs: { kind: 'miniapp', value: m.appId, displayName: m.appName } })
              } else {
                content.push({ type: 'text', text: `@${m.appName}` })
              }
              cursor = m.end
            }
            if (cursor < plainText.length) content.push({ type: 'text', text: plainText.slice(cursor) })
            event.preventDefault()
            editorRef.current?.chain().focus().insertContent(content).run()
            return true
          }
          if (plainText.trim() && isComposerPasteChip(plainText)) {
            event.preventDefault()
            editorRef.current?.chain().focus().insertContent({ type: 'pasteChip', attrs: { text: plainText } }).run()
            return true
          }
          event.preventDefault()
          editorRef.current?.chain().focus().insertContent(plainTextToTiptapParagraphContent(plainText)).run()
          return true
        }
        return false
      },
    },
    onUpdate: ({ editor: ed }) => {
      if (isRestoringDraftRef.current) return
      setDraft(ed.getText())
      let hasPaste = false
      let hasMentions = false
      ed.state.doc.descendants((node) => {
        if (node.type.name === 'pasteChip' || node.type.name === 'attachment') hasPaste = true
        else if (node.type.name === 'mention') hasMentions = true
      })
      setHasPasteChips(hasPaste || hasMentions)
      saveEditorDraft(draftKey, ed, files.current)

      const { from } = ed.state.selection
      const $pos = ed.state.doc.resolve(from)
      const textInParent = $pos.parent.textBetween(0, $pos.parentOffset, undefined, '\0')
      const lastAt = textInParent.lastIndexOf('@')
      if (lastAt !== -1) {
        const afterAt = textInParent.slice(lastAt + 1)
        const spaceOk = mentionQueryAllowsSpaces(afterAt, {
          gitPortals: [],
          environmentLabels: cachedEnvironmentMentionLabels(mentionProjectRef.current),
        })
        if ((!afterAt.includes(' ') || spaceOk) && !afterAt.includes('\0')) {
          const atPos = $pos.start() + lastAt
          let dismissChanged = false
          for (const pos of [...mentionDismissedAtRef.current]) {
            if (pos !== atPos) {
              mentionDismissedAtRef.current.delete(pos)
              dismissChanged = true
            }
          }
          if (mentionDismissedAtRef.current.has(atPos)) {
            if (dismissChanged) syncPortalMentionDismissed(ed, mentionDismissedAtRef.current)
            setMentionActive(false)
            mentionInfoRef.current = null
            return
          }
          if (dismissChanged) syncPortalMentionDismissed(ed, mentionDismissedAtRef.current)
          if (ed.view.composing) {
            if (!mentionActiveRef.current) mentionRef.current?.resetSelection?.()
            setMentionActive(true)
            mentionInfoRef.current = { atPos, query: afterAt }
            return
          }
          const firstEmptyQuery = mentionEmptyByAtRef.current.get(atPos)
          if (firstEmptyQuery !== undefined && !afterAt.startsWith(firstEmptyQuery)) {
            mentionEmptyByAtRef.current.delete(atPos)
          }
          const stillEmpty = mentionEmptyByAtRef.current.get(atPos)
          if (stillEmpty !== undefined && afterAt.startsWith(stillEmpty)) {
            setMentionActive(false)
            mentionInfoRef.current = null
          } else {
            if (!mentionActiveRef.current) mentionRef.current?.resetSelection?.()
            setMentionActive(true)
            mentionInfoRef.current = { atPos, query: afterAt }
          }
          return
        }
      }
      setMentionActive(false)
      mentionInfoRef.current = null
      mentionEmptyByAtRef.current.clear()
      if (mentionDismissedAtRef.current.size > 0) {
        mentionDismissedAtRef.current.clear()
        syncPortalMentionDismissed(ed, mentionDismissedAtRef.current)
      }
    },
  })

  editorRef.current = editor

  useEffect(() => {
    if (!editor || editor.isDestroyed || !draftKey) return
    const saved = getRoomDraft(draftKey)
    files.current = saved?.attachments ?? []
    isRestoringDraftRef.current = true
    try {
      if (saved?.docJson) editor.commands.setContent(restorableDraftDoc(saved.docJson), { emitUpdate: false })
      else if (saved?.text) editor.commands.setContent(plainTextToTiptapDoc(saved.text), { emitUpdate: false })
      else editor.commands.clearContent(false)
      setDraft(saved?.text ?? editor.getText())
      let hasSpecialNode = false
      editor.state.doc.descendants((node) => {
        if (node.type.name === 'mention' || node.type.name === 'pasteChip' || node.type.name === 'attachment') hasSpecialNode = true
      })
      setHasPasteChips(hasSpecialNode)
      setMentionActive(false)
      mentionInfoRef.current = null
      mentionEmptyByAtRef.current.clear()
      mentionDismissedAtRef.current.clear()
      syncPortalMentionDismissed(editor, mentionDismissedAtRef.current)
    } finally {
      isRestoringDraftRef.current = false
    }
  }, [editor, draftKey])

  useEffect(() => {
    if (editor && !editor.isDestroyed && (editor.storage as unknown as { sessionMentionDecoration?: { context: unknown } }).sessionMentionDecoration) {
      ;(editor.storage as unknown as { sessionMentionDecoration: { context: unknown } }).sessionMentionDecoration.context = sessionProjectOptions
      editor.view.dispatch(editor.state.tr)
    }
  }, [sessionProjectOptions, editor])

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.view.dom.setAttribute('aria-label', placeholder)
    editor.view.dispatch(editor.state.tr)
  }, [editor, placeholder])

  useEffect(() => {
    if (autoFocusOnMount && editor && !editor.isDestroyed) {
      editor.commands.focus()
    }
    onMounted?.()
  }, [autoFocusOnMount, editor, onMounted])

  const hasContent = Boolean(draft.trim()) || hasPasteChips || quotes.length > 0 || replyComments.length > 0

  return (
    <DesktopUserBubblePorts>
      <ComposerBox constrainWidth data-room-composer=""
        onDragOverCapture={event => {
          if (!enableAttachments || !event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          event.stopPropagation()
          event.dataTransfer.dropEffect = 'copy'
        }}
        onDropCapture={event => {
          if (!enableAttachments || !event.dataTransfer.files.length) return
          event.preventDefault()
          event.stopPropagation()
          void insertFiles(Array.from(event.dataTransfer.files))
        }}
      >
        {replyComments.length > 0 && onRemoveReplyComment && onClearReplyComments && (
          <ReplyCommentChips
            comments={replyComments}
            onOpen={requestReplyCommentEdit}
            onRemove={onRemoveReplyComment}
            onClear={onClearReplyComments}
          />
        )}
        {quotes.length > 0 && onRemoveQuoteAt && onClearQuotes && (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            <UserSelectionChip
              selections={quotes}
              onRemoveAt={onRemoveQuoteAt}
              onClear={onClearQuotes}
            />
          </div>
        )}
        <RoomMentionMembersProvider members={members}>
          {mentionInfoRef.current && mentionActive && (
            <MentionPopup
              ref={mentionRef}
              roomMembers={members}
              roomBots={bots}
              query={mentionInfoRef.current.query}
              onSelect={handleMentionSelect}
              onResultState={handleMentionResultState}
              onClose={handleMentionClose}
              showAgents={false}
              mcpRoute={null}
            />
          )}
          <EditorContent editor={editor} />
        </RoomMentionMembersProvider>
        <div className="mt-1.5 flex items-center justify-end gap-1.5">
          {enableAttachments && <>
            <input hidden ref={picker} type="file" multiple onChange={event => {
              void insertFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }} />
            <IconButton variant="ghost" size="sm" className="mr-auto" disabled={loadingFiles || sending}
              aria-label={t('mediaComposer.attach')} tooltip={t('mediaComposer.attach')} onClick={() => picker.current?.click()}>
              {loadingFiles ? <Loader2 className="animate-spin" /> : <Paperclip />}
            </IconButton>
          </>}
          {replying ? (
            <IconButton
              variant="ghost"
              size="sm"
              aria-label={t('rooms.stop')}
              tooltip={t('rooms.stop')}
              className="rounded-full border border-border"
              onClick={() => void onStop()}
            >
              <Square className="size-2.5" />
            </IconButton>
          ) : (
            <IconButton
              variant="ghost"
              size="sm"
              aria-label={t('rooms.send')}
              tooltip={t('rooms.send')}
              disabled={!hasContent || sending || loadingFiles}
              className="rounded-full border border-foreground bg-foreground text-background hover:bg-foreground/90 hover:text-background disabled:border-border disabled:bg-transparent disabled:text-muted-foreground disabled:opacity-30"
              onClick={() => void send()}
            >
              {sending ? <Loader2 className="animate-spin" /> : <ArrowUp />}
            </IconButton>
          )}
        </div>
      </ComposerBox>
    </DesktopUserBubblePorts>
  )
}
