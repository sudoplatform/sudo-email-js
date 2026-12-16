/**
 * Copyright © 2025 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Base64,
  DecodeError,
  DefaultLogger,
  FatalError,
  KeyNotFoundError,
  Logger,
  Buffer as BufferUtil,
} from '@sudoplatform/sudo-common'
import { SudoUserClient } from '@sudoplatform/sudo-user'
import { isLeft } from 'fp-ts/lib/Either'
import * as t from 'io-ts'
import { DateFromISOString } from 'io-ts-types'
import { PathReporter } from 'io-ts/PathReporter'
import { v4 } from 'uuid'
import {
  EmailMessageDateRangeInput,
  OnEmailMessageCreatedSubscription,
  OnEmailMessageDeletedSubscription,
  OnEmailMessageUpdatedSubscription,
  Rfc822HeaderInput,
  S3EmailObjectInput,
  SealedEmailMessage,
  ListScheduledDraftMessagesForEmailAddressIdInput as ListScheduledDraftMessagesForEmailAddressIdRequest,
  EmailMessageEncryptionStatus,
} from '../../../gen/graphqlTypes'
import {
  ConnectionState,
  EmailMessage,
  EmailMessageDateRange,
  EmailMessageSubscriber,
  EncryptionStatus,
} from '../../../public'
import {
  InternalError,
  InvalidArgumentError,
  MessageNotFoundError,
  MessageSizeLimitExceededError,
  UnsupportedKeyTypeError,
} from '../../../public/errors'
import { DraftEmailMessageEntity } from '../../domain/entities/message/draftEmailMessageEntity'
import { DraftEmailMessageMetadataEntity } from '../../domain/entities/message/draftEmailMessageMetadataEntity'
import { EmailMessageEntity } from '../../domain/entities/message/emailMessageEntity'
import {
  CancelScheduledDraftMessageInput,
  DeleteDraftsInput,
  DeleteEmailMessagesInput,
  EmailMessageService,
  EmailMessageServiceDeleteDraftsError,
  EmailMessageServiceSubscribeToEmailMessagesInput,
  EmailMessageServiceUnsubscribeFromEmailMessagesInput,
  GetDraftInput,
  GetEmailMessageInput,
  GetEmailMessageWithBodyInput,
  ListDraftsMetadataForEmailAddressIdInput,
  ListDraftsMetadataForEmailAddressIdOutput,
  ListEmailMessagesForEmailAddressIdInput,
  ListEmailMessagesForEmailAddressIdOutput,
  ListEmailMessagesForEmailFolderIdInput,
  ListEmailMessagesForEmailFolderIdOutput,
  ListEmailMessagesInput,
  ListEmailMessagesOutput,
  ListScheduledDraftMessagesForEmailAddressIdInput,
  ListScheduledDraftMessagesOutput,
  SaveDraftInput,
  ScheduleSendDraftMessageInput,
  SendEmailMessageOutput,
  SendEncryptedMessageInput,
  SendMessageInput,
  UpdateEmailMessagesInput,
  UpdateEmailMessagesOutput,
} from '../../domain/entities/message/emailMessageService'
import { EmailMessageWithBodyEntity } from '../../domain/entities/message/emailMessageWithBodyEntity'
import { SealedEmailMessageEntity } from '../../domain/entities/message/sealedEmailMessageEntity'
import { EmailCryptoService } from '../../domain/entities/secure/emailCryptoService'
import {
  LEGACY_BODY_CONTENT_ID,
  SecureEmailAttachmentType,
} from '../../domain/entities/secure/secureEmailAttachmentType'
import { arrayBufferToString } from '../../util/buffer'
import {
  EmailMessageDetails,
  Rfc822MessageDataProcessor,
} from '../../util/rfc822MessageDataProcessor'
import { gunzipAsync } from '../../util/zlibAsync'
import { ApiClient } from '../common/apiClient'
import { EmailServiceConfig } from '../common/config'
import { DeviceKeyWorker, KeyType } from '../common/deviceKeyWorker'
import {
  S3BulkDeleteError,
  S3Client,
  S3DownloadError,
  S3Error,
  S3GetHeadObjectDataError,
} from '../common/s3Client'
import {
  Subscribable,
  SubscriptionManager,
  SubscriptionResult,
} from '../common/subscriptionManager'
import { SortOrderTransformer } from '../common/transformer/sortOrderTransformer'
import { ListEmailMessagesFilterTransformer } from '../common/transformer/listEmailMessagesFilterTransformer'
import { withDefault } from '../common/withDefault'
import { SealedEmailMessageEntityTransformer } from './transformer/sealedEmailMessageEntityTransformer'
import { SendEmailMessageResultTransformer } from './transformer/sendEmailMessageResultTransformer'
import { ScheduledDraftMessageEntity } from '../../domain/entities/message/scheduledDraftMessageEntity'
import { ScheduledDraftMessageTransformer } from './transformer/scheduledDraftMessageTransformer'
import { ScheduledDraftMessageFilterTransformer } from './transformer/scheduledDraftMessageFilterTransformer'
import { EmailMessageUtil } from '../../util/emailMessageUtil'
import { EmailMessageBodyCache } from '../../domain/entities/message/emailMessageBodyCache'

const EmailAddressEntityCodec = t.intersection(
  [t.type({ emailAddress: t.string }), t.partial({ displayName: t.string })],
  'EmailAddressEntity',
)
const EmailUnsubscribeHeadersCodec = t.partial({
  oneClickUrl: t.string,
  landingPageUrl: t.string,
  mailto: t.string,
})
const EmailHeaderDetailsCodec = t.intersection(
  [
    t.type({
      from: t.array(EmailAddressEntityCodec),
      to: t.array(EmailAddressEntityCodec),
      cc: t.array(EmailAddressEntityCodec),
      bcc: t.array(EmailAddressEntityCodec),
      replyTo: t.array(EmailAddressEntityCodec),

      // Messages processed prior to support for hasAttachments
      // will not have this property in their sealed data so we
      // need to allow for this possibility. We do this simply
      // by defaulting to false and not exposing the possibility
      // of this being undefined outside the SDK.
      hasAttachments: withDefault(t.boolean, false),
    }),
    t.partial({
      subject: t.string,
      date: DateFromISOString,
      inReplyTo: t.string,
      references: t.array(t.string),
      unsubscribe: EmailUnsubscribeHeadersCodec,
    }),
  ],
  'EmailHeaderDetails',
)
type EmailHeaderDetails = t.TypeOf<typeof EmailHeaderDetailsCodec>

export class DefaultEmailMessageService implements EmailMessageService {
  private readonly log: Logger

  private readonly createSubscriptionManager: SubscriptionManager<
    OnEmailMessageCreatedSubscription,
    EmailMessageSubscriber
  >

  private readonly deleteSubscriptionManager: SubscriptionManager<
    OnEmailMessageDeletedSubscription,
    EmailMessageSubscriber
  >

  private readonly updateSubscriptionManager: SubscriptionManager<
    OnEmailMessageUpdatedSubscription,
    EmailMessageSubscriber
  >

  constructor(
    private readonly appSync: ApiClient,
    private readonly userClient: SudoUserClient,
    private readonly s3Client: S3Client,
    private readonly deviceKeyWorker: DeviceKeyWorker,
    private readonly emailServiceConfig: EmailServiceConfig,
    private readonly emailCryptoService: EmailCryptoService,
    private readonly emailMessageBodyCache: EmailMessageBodyCache,
  ) {
    this.log = new DefaultLogger(this.constructor.name)
    this.createSubscriptionManager = new SubscriptionManager<
      OnEmailMessageCreatedSubscription,
      EmailMessageSubscriber
    >()

    this.deleteSubscriptionManager = new SubscriptionManager<
      OnEmailMessageDeletedSubscription,
      EmailMessageSubscriber
    >()

    this.updateSubscriptionManager = new SubscriptionManager<
      OnEmailMessageUpdatedSubscription,
      EmailMessageSubscriber
    >()
  }

  private readonly Defaults = {
    IdentityIdClaimName: 'custom:identityId',
    Metadata: {
      KeyIdName: 'key-id',
      AlgorithmName: 'algorithm',
      WrappedKeyName: 'wrapped-key',
    },
    SymmetricKeyEncryptionAlgorithm: 'AES/CBC/PKCS7Padding',
    PerDraftKeySizeBytes: 32,
  }

  async saveDraft(
    input: SaveDraftInput,
  ): Promise<DraftEmailMessageMetadataEntity> {
    const { id, emailAddressId, updatedAt, emailAliasId } =
      await this.sealAndUploadDraft(input)
    return { id, emailAddressId, updatedAt, emailAliasId }
  }

  /**
   * Seals `rfc822Data` with a per-draft key and uploads it as the draft's S3
   * object, returning the per-draft key and metadata used alongside the
   * usual draft metadata entity. See {@link getOrCreatePerDraftKey} for how
   * the key is chosen.
   */
  private async sealAndUploadDraft({
    rfc822Data,
    senderEmailAddressId,
    id,
    emailAliasId,
    existingMetadata,
  }: SaveDraftInput): Promise<
    DraftEmailMessageMetadataEntity & {
      perDraftKey: ArrayBuffer
      metadata: Record<string, string>
    }
  > {
    const { perDraftKey, keyId, wrappedKey } =
      await this.getOrCreatePerDraftKey(existingMetadata)

    let keyPrefix =
      await this.constructS3KeyForEmailAddressId(senderEmailAddressId)
    keyPrefix = `${keyPrefix}/draft`
    keyPrefix = this.addEmailMaskIdToS3KeyPrefix(keyPrefix, emailAliasId)
    const draftId = id ?? v4()
    const key = `${keyPrefix}/${draftId}`
    const sealed = await this.deviceKeyWorker.encryptWithSymmetricKey({
      key: perDraftKey,
      data: rfc822Data,
    })
    const metadata = {
      [this.Defaults.Metadata.KeyIdName]: keyId,
      [this.Defaults.Metadata.AlgorithmName]:
        this.Defaults.SymmetricKeyEncryptionAlgorithm,
      [this.Defaults.Metadata.WrappedKeyName]: wrappedKey,
    }
    const draft = await this.s3Client.upload({
      bucket: this.emailServiceConfig.bucket,
      region: this.emailServiceConfig.region,
      key,
      body: Base64.encode(sealed),
      metadata,
    })

    return {
      id: draftId,
      emailAddressId: senderEmailAddressId,
      updatedAt: draft.lastModified,
      emailAliasId,
      perDraftKey,
      metadata,
    }
  }

  /**
   * The per-draft key to seal a draft's body with, and the metadata that
   * records it.
   *
   * If `existingMetadata` identifies a draft already sealed with a per-draft
   * key, that key is unwrapped and reused, so a pending scheduled send keyed
   * on it is not invalidated. Otherwise a new per-draft key is generated and
   * wrapped under the current device symmetric key.
   */
  private async getOrCreatePerDraftKey(
    existingMetadata: Record<string, string> | undefined,
  ): Promise<{ perDraftKey: ArrayBuffer; keyId: string; wrappedKey: string }> {
    const existingKeyId = existingMetadata?.[this.Defaults.Metadata.KeyIdName]
    const existingWrappedKey =
      existingMetadata?.[this.Defaults.Metadata.WrappedKeyName]
    if (existingKeyId && existingWrappedKey) {
      const perDraftKey = await this.deviceKeyWorker.unsealSymmetricKeyData({
        keyId: existingKeyId,
        encrypted: existingWrappedKey,
      })
      return {
        perDraftKey,
        keyId: existingKeyId,
        wrappedKey: existingWrappedKey,
      }
    }

    const perDraftKey = await this.deviceKeyWorker.generateRandomData(
      this.Defaults.PerDraftKeySizeBytes,
    )
    const keyId = await this.deviceKeyWorker.getCurrentSymmetricKeyId()
    if (!keyId) {
      throw new KeyNotFoundError('Symmetric key not found')
    }
    const wrappedKey = await this.deviceKeyWorker.sealString({
      keyType: KeyType.SymmetricKey,
      payload: perDraftKey,
      keyId,
    })
    return { perDraftKey, keyId, wrappedKey }
  }

  async deleteDrafts({
    ids,
    emailAddressId,
    emailAliasId,
  }: DeleteDraftsInput): Promise<{ id: string; reason: string }[]> {
    let keyPrefix = await this.constructS3KeyForEmailAddressId(emailAddressId)
    keyPrefix = `${keyPrefix}/draft`
    keyPrefix = this.addEmailMaskIdToS3KeyPrefix(keyPrefix, emailAliasId)
    const keys = ids.map((id) => `${keyPrefix}/${id}`)
    try {
      const failedIds = await this.s3Client.bulkDelete({
        bucket: this.emailServiceConfig.bucket,
        region: this.emailServiceConfig.region,
        keys,
      })
      return failedIds.map((val) => ({
        id: val.key.substring(val.key.lastIndexOf('/') + 1),
        reason: val.reason,
      }))
    } catch (error) {
      if (error instanceof S3BulkDeleteError) {
        throw new EmailMessageServiceDeleteDraftsError(
          ids,
          error.msg ?? error.message ?? 'Unknown error',
        )
      }
      throw error
    }
  }

  async getDraft({
    id,
    emailAddressId,
    emailAliasId,
  }: GetDraftInput): Promise<DraftEmailMessageEntity | undefined> {
    let keyPrefix = await this.constructS3KeyForEmailAddressId(emailAddressId)
    keyPrefix = `${keyPrefix}/draft`
    keyPrefix = this.addEmailMaskIdToS3KeyPrefix(keyPrefix, emailAliasId)
    const key = `${keyPrefix}/${id}`
    let sealedString: string
    let metadata: Record<string, string> | undefined
    let keyId: string | undefined
    let algorithm: string | undefined
    let updatedAt: Date

    try {
      const result = await this.s3Client.download({
        bucket: this.emailServiceConfig.bucket,
        region: this.emailServiceConfig.region,
        key,
      })
      updatedAt = result.lastModified
      sealedString = result.body
      // Metadata are stored as lower case, so snake case is used.
      metadata = result.metadata
      keyId = metadata?.[this.Defaults.Metadata.KeyIdName]
      algorithm = metadata?.[this.Defaults.Metadata.AlgorithmName]
    } catch (error: unknown) {
      const s3DownloadError = error as S3DownloadError
      if (s3DownloadError.code === S3Error.NoSuchKey) {
        return undefined
      }
      throw error
    }
    if (!metadata) {
      throw new InternalError('No metadata associated with s3 object')
    }
    if (!keyId) {
      throw new InternalError('No sealed keyId associated with s3 object')
    }
    if (!algorithm) {
      throw new InternalError('No sealed algorithm associated with s3 object')
    }
    const wrappedKey = metadata[this.Defaults.Metadata.WrappedKeyName]

    const unsealedData = wrappedKey
      ? await this.unsealWithPerDraftKey({ keyId, wrappedKey, sealedString })
      : await this.deviceKeyWorker.unsealString({
          keyType:
            algorithm === this.Defaults.SymmetricKeyEncryptionAlgorithm
              ? KeyType.SymmetricKey
              : KeyType.KeyPair,
          keyId,
          encrypted: sealedString,
        })

    if (
      unsealedData.includes(SecureEmailAttachmentType.BODY.contentId) ||
      unsealedData.includes(LEGACY_BODY_CONTENT_ID)
    ) {
      const emailMessageUtil = new EmailMessageUtil({
        emailCryptoService: this.emailCryptoService,
      })
      const rfc822Data =
        await emailMessageUtil.processDownloadedEncryptedMessage(unsealedData)
      return {
        id,
        emailAddressId,
        updatedAt,
        rfc822Data,
        emailAliasId,
        metadata,
      }
    }

    return {
      id,
      emailAddressId,
      updatedAt,
      rfc822Data: BufferUtil.fromString(unsealedData),
      emailAliasId,
      metadata,
    }
  }

  /**
   * Unwraps a draft's per-draft key and decrypts its sealed body with it.
   */
  private async unsealWithPerDraftKey({
    keyId,
    wrappedKey,
    sealedString,
  }: {
    keyId: string
    wrappedKey: string
    sealedString: string
  }): Promise<string> {
    const perDraftKey = await this.deviceKeyWorker.unsealSymmetricKeyData({
      keyId,
      encrypted: wrappedKey,
    })
    const decrypted = await this.deviceKeyWorker.decryptWithSymmetricKey({
      key: perDraftKey,
      data: Base64.decode(sealedString),
    })
    return new TextDecoder('utf-8', { fatal: true }).decode(decrypted)
  }

  async listDraftsMetadataForEmailAddressId({
    emailAddressId,
    limit = 10,
    nextToken = undefined,
  }: ListDraftsMetadataForEmailAddressIdInput): Promise<ListDraftsMetadataForEmailAddressIdOutput> {
    const keyPrefix = await this.constructS3KeyForEmailAddressId(emailAddressId)
    const draftPrefix = `${keyPrefix}/draft/`
    const result = await this.s3Client.list({
      bucket: this.emailServiceConfig.bucket,
      region: this.emailServiceConfig.region,
      prefix: draftPrefix,
      limit,
      nextToken,
    })
    const items: DraftEmailMessageMetadataEntity[] = []
    result.results?.forEach((result) => {
      let maskId: string | undefined
      let prefix = draftPrefix
      if (result.key.includes('/mask')) {
        maskId = this.extractEmailMaskIdFromDraftMessageS3Key(result.key)
        prefix = `${draftPrefix}mask/${maskId}/`
      }
      items.push({
        id: result.key.replace(prefix, ''),
        emailAddressId,
        updatedAt: result.lastModified,
        emailAliasId: maskId,
      })
    })
    return {
      items,
      nextToken: result.nextToken,
      emailAddressId,
    }
  }

  async scheduleSendDraftMessage({
    id,
    emailAddressId,
    emailAliasId,
    sendAt,
  }: ScheduleSendDraftMessageInput): Promise<ScheduledDraftMessageEntity> {
    this.log.debug(this.scheduleSendDraftMessage.name, {
      id,
      emailAddressId,
      emailAliasId,
      sendAt,
    })
    let keyPrefix = await this.constructS3KeyForEmailAddressId(emailAddressId)
    keyPrefix = `${keyPrefix}/draft`
    keyPrefix = this.addEmailMaskIdToS3KeyPrefix(keyPrefix, emailAliasId)
    const key = `${keyPrefix}/${id}`
    let metadata: Record<string, string> | undefined

    try {
      const headObjectData = await this.s3Client.getHeadObjectData({
        bucket: this.emailServiceConfig.bucket,
        region: this.emailServiceConfig.region,
        key,
      })

      if (!headObjectData) {
        this.log.error('Draft message not found', { id, emailAddressId, key })
        throw new MessageNotFoundError(`Draft message not found ${id}`)
      }
      metadata = headObjectData.metadata
    } catch (error: unknown) {
      const s3GetHeadObjectError = error as S3GetHeadObjectDataError
      if (s3GetHeadObjectError.code === S3Error.NoSuchKey) {
        this.log.error('Draft message not found', { id, emailAddressId, key })
        throw new MessageNotFoundError(`Draft message not found ${id}`)
      }
      this.log.error('Error getting draft message metadata', { error })
      throw error
    }

    const keyId = metadata?.[this.Defaults.Metadata.KeyIdName]
    const algorithm = metadata?.[this.Defaults.Metadata.AlgorithmName]
    if (!keyId) {
      throw new InternalError('No sealed keyId associated with s3 object')
    }
    if (!algorithm) {
      throw new InternalError('No sealed algorithm associated with s3 object')
    }
    if (algorithm !== this.Defaults.SymmetricKeyEncryptionAlgorithm) {
      throw new UnsupportedKeyTypeError(
        `Key Type not supported for schedule sending drafts ${KeyType.KeyPair}`,
      )
    }

    const wrappedKey = metadata?.[this.Defaults.Metadata.WrappedKeyName]
    const perDraftKey = wrappedKey
      ? await this.deviceKeyWorker.unsealSymmetricKeyData({
          keyId,
          encrypted: wrappedKey,
        })
      : await this.upgradeLegacyDraftToPerDraftKey({
          id,
          emailAddressId,
          emailAliasId,
          key,
          keyId,
        })

    const result = await this.appSync.scheduleSendDraftMessage({
      draftMessageKey: key,
      emailAddressId,
      emailMaskId: emailAliasId,
      sendAtEpochMs: sendAt.getTime(),
      symmetricKey: Base64.encode(perDraftKey),
    })
    return ScheduledDraftMessageTransformer.toEntity(result)
  }

  /**
   * Upgrades a draft that was sealed directly with the device key to be
   * sealed with its own per-draft key instead, and returns that new key.
   *
   * The draft is downloaded, unsealed with the device key, resealed under a
   * new per-draft key, and re-uploaded with the wrapped key in its metadata.
   */
  private async upgradeLegacyDraftToPerDraftKey({
    id,
    emailAddressId,
    emailAliasId,
    key,
    keyId,
  }: {
    id: string
    emailAddressId: string
    emailAliasId?: string
    key: string
    keyId: string
  }): Promise<ArrayBuffer> {
    const result = await this.s3Client.download({
      bucket: this.emailServiceConfig.bucket,
      region: this.emailServiceConfig.region,
      key,
    })
    const unsealedData = await this.deviceKeyWorker.unsealString({
      keyType: KeyType.SymmetricKey,
      keyId,
      encrypted: result.body,
    })
    const upgraded = await this.sealAndUploadDraft({
      rfc822Data: BufferUtil.fromString(unsealedData),
      senderEmailAddressId: emailAddressId,
      id,
      emailAliasId,
    })
    return upgraded.perDraftKey
  }

  async cancelScheduledDraftMessage({
    id,
    emailAddressId,
    emailAliasId,
  }: CancelScheduledDraftMessageInput): Promise<string> {
    this.log.debug(this.cancelScheduledDraftMessage.name, {
      id,
      emailAddressId,
      emailAliasId,
    })
    let keyPrefix = await this.constructS3KeyForEmailAddressId(emailAddressId)
    keyPrefix = `${keyPrefix}/draft`
    keyPrefix = this.addEmailMaskIdToS3KeyPrefix(keyPrefix, emailAliasId)
    const key = `${keyPrefix}/${id}`

    const result = await this.appSync.cancelScheduledDraftMessage({
      draftMessageKey: key,
      emailAddressId,
      emailMaskId: emailAliasId,
    })
    return result.substring(result.lastIndexOf('/') + 1)
  }

  async listScheduledDraftMessagesForEmailAddressId({
    emailAddressId,
    filter,
    limit,
    nextToken,
  }: ListScheduledDraftMessagesForEmailAddressIdInput): Promise<ListScheduledDraftMessagesOutput> {
    this.log.debug(this.listScheduledDraftMessagesForEmailAddressId.name, {
      emailAddressId,
      filter,
      limit,
      nextToken,
    })

    const input: ListScheduledDraftMessagesForEmailAddressIdRequest = {
      emailAddressId,
      limit,
      nextToken,
    }
    if (filter) {
      input.filter = ScheduledDraftMessageFilterTransformer.toGraphQl(filter)
    }
    const result =
      await this.appSync.listScheduledDraftMessagesForEmailAddressId(input)
    return {
      nextToken: result.nextToken ?? undefined,
      scheduledDraftMessages: result.items.map((s) =>
        ScheduledDraftMessageTransformer.toEntity(s),
      ),
    }
  }

  async sendMessage({
    message,
    senderEmailAddressId,
    senderEmailAliasId,
    emailMessageMaxOutboundMessageSize,
  }: SendMessageInput): Promise<SendEmailMessageOutput> {
    this.log.debug(this.sendMessage.name, {
      message,
      senderEmailAddressId,
      emailMessageMaxOutboundMessageSize,
    })
    const senderId = senderEmailAddressId ?? senderEmailAliasId

    if (!senderId) {
      throw new InvalidArgumentError(
        'Either senderEmailAddressId or senderEmailAliasId must be provided',
      )
    }

    const rfc822Data = Rfc822MessageDataProcessor.encodeToInternetMessageBuffer(
      {
        ...message,
        encryptionStatus: EncryptionStatus.UNENCRYPTED,
      },
    )
    if (rfc822Data.byteLength > emailMessageMaxOutboundMessageSize) {
      throw new MessageSizeLimitExceededError(
        `Email message size exceeded. Limit: ${emailMessageMaxOutboundMessageSize} bytes`,
      )
    }

    const s3MessageObject = await this.uploadDataToTransientBucket(
      senderId,
      rfc822Data,
    )

    const result = senderEmailAddressId
      ? await this.appSync.sendEmailMessage({
          emailAddressId: senderId,
          message: s3MessageObject,
        })
      : await this.appSync.sendMaskedEmailMessage({
          emailMaskId: senderId,
          message: s3MessageObject,
          encryptionStatus: EmailMessageEncryptionStatus.Unencrypted,
          rfc822Header: this.constructRfc822HeaderInput(message),
        })
    const resultTransformer = new SendEmailMessageResultTransformer()
    return resultTransformer.transformGraphQL(result)
  }

  async sendEncryptedMessage({
    message,
    emailAddressesPublicInfo,
    senderEmailAddressId,
    senderEmailAliasId,
    emailMessageMaxOutboundMessageSize,
  }: SendEncryptedMessageInput): Promise<SendEmailMessageOutput> {
    this.log.debug(this.sendEncryptedMessage.name, {
      message,
      emailAddressesPublicInfo,
      senderEmailAddressId,
    })
    const senderId = senderEmailAddressId ?? senderEmailAliasId

    if (!senderId) {
      throw new InvalidArgumentError(
        'Either senderEmailAddressId or senderEmailAliasId must be provided',
      )
    }
    const emailMessageUtil = new EmailMessageUtil({
      emailCryptoService: this.emailCryptoService,
    })

    const encryptedRfc822Data = await emailMessageUtil.encryptInNetworkMessage(
      message,
      emailAddressesPublicInfo,
    )

    if (encryptedRfc822Data.byteLength > emailMessageMaxOutboundMessageSize) {
      throw new MessageSizeLimitExceededError(
        `Email message size exceeded. Limit: ${emailMessageMaxOutboundMessageSize} bytes`,
      )
    }

    const s3MessageObject = await this.uploadDataToTransientBucket(
      senderId,
      encryptedRfc822Data,
    )

    const rfc822Header = this.constructRfc822HeaderInput(message)

    const result = senderEmailAddressId
      ? await this.appSync.sendEncryptedEmailMessage({
          emailAddressId: senderEmailAddressId,
          message: s3MessageObject,
          rfc822Header,
        })
      : await this.appSync.sendMaskedEmailMessage({
          emailMaskId: senderId,
          message: s3MessageObject,
          encryptionStatus: EmailMessageEncryptionStatus.Encrypted,
          rfc822Header,
        })
    const resultTransformer = new SendEmailMessageResultTransformer()
    return resultTransformer.transformGraphQL(result)
  }

  private constructRfc822HeaderInput(
    message: EmailMessageDetails,
  ): Rfc822HeaderInput {
    const rfc822Header: Rfc822HeaderInput = {
      from: Rfc822MessageDataProcessor.emailAddressDetailToString(
        message.from[0],
      ),
      to:
        message.to?.map((a) =>
          Rfc822MessageDataProcessor.emailAddressDetailToString(a),
        ) ?? [],
      cc:
        message.cc?.map((a) =>
          Rfc822MessageDataProcessor.emailAddressDetailToString(a),
        ) ?? [],
      bcc:
        message.bcc?.map((a) =>
          Rfc822MessageDataProcessor.emailAddressDetailToString(a),
        ) ?? [],
      replyTo:
        message.replyTo?.map((a) =>
          Rfc822MessageDataProcessor.emailAddressDetailToString(a),
        ) ?? [],
      subject: message.subject,
      hasAttachments:
        (message.attachments ? message.attachments.length > 0 : false) ||
        (message.inlineAttachments
          ? message.inlineAttachments.length > 0
          : false),
      dateEpochMs: new Date().getTime(),
    }
    if (message.forwardMessageId) {
      rfc822Header.references = [message.forwardMessageId]
    }
    if (message.replyMessageId) {
      rfc822Header.inReplyTo = message.replyMessageId
    }
    return rfc822Header
  }

  async updateMessages({
    ids,
    values,
  }: UpdateEmailMessagesInput): Promise<UpdateEmailMessagesOutput> {
    const result = await this.appSync.updateEmailMessages({
      messageIds: ids,
      values,
    })

    return {
      status: result.status,
      successMessages: result.successMessages?.map((m) => ({
        id: m.id,
        createdAt: new Date(m.createdAtEpochMs),
        updatedAt: new Date(m.updatedAtEpochMs),
      })),
      failureMessages: result.failedMessages ?? undefined,
    }
  }

  async deleteMessages({ ids }: DeleteEmailMessagesInput): Promise<string[]> {
    const result = await this.appSync.deleteEmailMessages({ messageIds: ids })
    return result
  }

  async getEmailMessageWithBody({
    id,
    emailAddressId,
  }: GetEmailMessageWithBodyInput): Promise<
    EmailMessageWithBodyEntity | undefined
  > {
    this.log.debug(this.getEmailMessageWithBody.name, { id })

    const sealedEmailMessage = await this.appSync.getEmailMessage(id)
    if (
      !sealedEmailMessage ||
      sealedEmailMessage.emailAddressId !== emailAddressId
    ) {
      return undefined
    }

    const s3Key = sealedEmailMessage.rfc822DataAttributes.key
    this.log.debug('s3 key', { key: s3Key })
    let sealedString: string
    let contentEncoding: string | undefined
    try {
      // Cache-first retrieval: check the local cache before hitting S3
      const cacheResult = await this.emailMessageBodyCache.get(id)
      if (cacheResult) {
        this.log.debug('Cache hit', { id })
        sealedString = cacheResult.sealedBlob
        contentEncoding = cacheResult.contentEncoding
      } else {
        this.log.debug('Cache miss', { id })
        const result = await this.s3Client.download({
          bucket: sealedEmailMessage.rfc822DataAttributes.bucket,
          region: this.emailServiceConfig.region,
          key: s3Key,
        })
        sealedString = result.body
        contentEncoding = result.contentEncoding

        // Extract sudoId from owners for cache storage (may be undefined)
        const sudoOwner = sealedEmailMessage.owners.find(
          (owner) => owner.issuer === 'sudoplatform.sudoservice',
        )
        // Fire and forget this
        void this.emailMessageBodyCache.put({
          messageId: id,
          sudoId: sudoOwner?.id,
          emailAddressId,
          sealedBlob: sealedString,
          contentEncoding,
        })
      }
      this.log.debug('sealedString', { sealedString })

      const contentEncodingValues = (
        contentEncoding?.split(',') ?? [
          'sudoplatform-crypto',
          'sudoplatform-binary-data',
        ]
      ).reverse()
      let decodedString = sealedString
      for (const encodingValue of contentEncodingValues) {
        switch (encodingValue.trim().toLowerCase()) {
          case 'sudoplatform-compression':
            const decompressed = await gunzipAsync(Base64.decode(decodedString))
            decodedString = new TextDecoder().decode(decompressed)
            break
          case 'sudoplatform-crypto':
            decodedString = await this.deviceKeyWorker.unsealString({
              keyType: KeyType.KeyPair,
              keyId: sealedEmailMessage.rfc822Header.keyId,
              encrypted: decodedString,
            })
            break
          case 'sudoplatform-binary-data': //no-op
            break
          default:
            throw new DecodeError(
              `Invalid Content-Encoding value: ${encodingValue}`,
            )
        }
      }

      // Check for encrypted body attachment
      if (
        decodedString.includes(SecureEmailAttachmentType.BODY.contentId) ||
        decodedString.includes(LEGACY_BODY_CONTENT_ID)
      ) {
        const emailMessageUtil = new EmailMessageUtil({
          emailCryptoService: this.emailCryptoService,
        })
        const data =
          await emailMessageUtil.processDownloadedEncryptedMessage(
            decodedString,
          )
        decodedString = arrayBufferToString(data)
      }

      const message =
        await Rfc822MessageDataProcessor.parseInternetMessageData(decodedString)

      return {
        id,
        body: message.body ?? '',
        attachments: message.attachments ?? [],
        inlineAttachments: message.inlineAttachments ?? [],
      }
    } catch (error: unknown) {
      this.log.error('Error getting RFC822 data', { error })
      const s3DownloadError = error as S3DownloadError
      if (s3DownloadError.code === S3Error.NoSuchKey) {
        return undefined
      }
      throw error
    }
  }

  async getMessage(
    input: GetEmailMessageInput,
  ): Promise<EmailMessageEntity | undefined> {
    const result = await this.appSync.getEmailMessage(input.id)
    if (!result) {
      return undefined
    }
    const transformer = new SealedEmailMessageEntityTransformer()
    const sealedEmailMessage = transformer.transformGraphQL(result)
    const unsealedEmailMessage =
      await this.unsealEmailMessage(sealedEmailMessage)
    return unsealedEmailMessage
  }

  async listMessages({
    dateRange,
    limit,
    sortOrder,
    nextToken,
    includeDeletedMessages,
  }: ListEmailMessagesInput): Promise<ListEmailMessagesOutput> {
    const sortOrderTransformer = new SortOrderTransformer()
    const sortOrderInput = sortOrder
      ? sortOrderTransformer.fromAPItoGraphQL(sortOrder)
      : undefined
    const inputDateRange = dateRange
      ? this.validateDateRange(dateRange)
      : undefined

    const response = await this.appSync.listEmailMessages(
      inputDateRange,
      limit,
      sortOrderInput,
      nextToken,
      includeDeletedMessages,
    )
    let sealedEmailMessages: SealedEmailMessageEntity[] = []
    if (response.items) {
      const transformer = new SealedEmailMessageEntityTransformer()
      sealedEmailMessages = response.items.map((item) =>
        transformer.transformGraphQL(item),
      )
    }
    const unsealedEmailMessages = await Promise.all(
      sealedEmailMessages.map(async (message) => {
        return await this.unsealEmailMessage(message)
      }),
    )
    return {
      emailMessages: unsealedEmailMessages,
      nextToken: response.nextToken ?? undefined,
    }
  }

  async listMessagesForEmailAddressId({
    emailAddressId,
    dateRange,
    limit,
    sortOrder,
    nextToken,
    includeDeletedMessages,
  }: ListEmailMessagesForEmailAddressIdInput): Promise<ListEmailMessagesForEmailAddressIdOutput> {
    const sortOrderTransformer = new SortOrderTransformer()
    const sortOrderInput = sortOrder
      ? sortOrderTransformer.fromAPItoGraphQL(sortOrder)
      : undefined
    const inputDateRange = dateRange
      ? this.validateDateRange(dateRange)
      : undefined

    const response = await this.appSync.listEmailMessagesForEmailAddressId(
      emailAddressId,
      inputDateRange,
      limit,
      sortOrderInput,
      nextToken,
      includeDeletedMessages,
    )
    let sealedEmailMessages: SealedEmailMessageEntity[] = []
    if (response.items) {
      const transformer = new SealedEmailMessageEntityTransformer()
      sealedEmailMessages = response.items.map((item) =>
        transformer.transformGraphQL(item),
      )
    }
    const unsealedEmailMessages = await Promise.all(
      sealedEmailMessages.map(async (message) => {
        return await this.unsealEmailMessage(message)
      }),
    )
    return {
      emailMessages: unsealedEmailMessages,
      nextToken: response.nextToken ?? undefined,
    }
  }

  async listMessagesForEmailFolderId({
    filter,
    folderId,
    dateRange,
    limit,
    sortOrder,
    nextToken,
    includeDeletedMessages,
  }: ListEmailMessagesForEmailFolderIdInput): Promise<ListEmailMessagesForEmailFolderIdOutput> {
    const sortOrderTransformer = new SortOrderTransformer()
    const sortOrderInput = sortOrder
      ? sortOrderTransformer.fromAPItoGraphQL(sortOrder)
      : undefined
    const inputDateRange = dateRange
      ? this.validateDateRange(dateRange)
      : undefined
    const inputFilter = filter
      ? ListEmailMessagesFilterTransformer.toGraphQL(filter)
      : undefined

    const response = await this.appSync.listEmailMessagesForEmailFolderId(
      folderId,
      inputDateRange,
      limit,
      sortOrderInput,
      nextToken,
      includeDeletedMessages,
      inputFilter,
    )
    let sealedEmailMessages: SealedEmailMessageEntity[] = []
    if (response.items) {
      const transformer = new SealedEmailMessageEntityTransformer()
      sealedEmailMessages = response.items.map((item) =>
        transformer.transformGraphQL(item),
      )
    }
    const unsealedEmailMessages = await Promise.all(
      sealedEmailMessages.map(async (message) => {
        return await this.unsealEmailMessage(message)
      }),
    )
    return {
      emailMessages: unsealedEmailMessages,
      nextToken: response.nextToken ?? undefined,
    }
  }

  private async constructS3KeyForEmailAddressId(
    emailAddressId: string,
  ): Promise<string> {
    const idToken = await this.userClient.getIdToken()
    const identityId = await this.userClient.getUserClaim(
      this.Defaults.IdentityIdClaimName,
    )
    this.log.debug('ID info', { idToken, identityId })

    if (typeof identityId !== 'string' || !identityId.length) {
      throw new InternalError('Unable to find identity id')
    }
    return `${identityId}/email/${emailAddressId}`
  }

  private addEmailMaskIdToS3KeyPrefix(
    keyPrefix: string,
    emailAliasId?: string,
  ): string {
    return emailAliasId ? `${keyPrefix}/mask/${emailAliasId}` : keyPrefix
  }

  private extractEmailMaskIdFromDraftMessageS3Key(
    key: string,
  ): string | undefined {
    const regex = /\/mask\/([^/]+)\// // matches '/mask/{emailAliasId}/'
    const match = key.match(regex)
    if (match && match[1]) {
      return match[1]
    }
    return undefined
  }

  // Visible for testing
  public async unsealEmailMessage(
    sealedEmailMessage: SealedEmailMessageEntity,
  ): Promise<EmailMessageEntity> {
    const emailMessageEntity: EmailMessageEntity = {
      id: sealedEmailMessage.id,
      owner: sealedEmailMessage.owner,
      owners: sealedEmailMessage.owners,
      emailAddressId: sealedEmailMessage.emailAddressId,
      keyId: sealedEmailMessage.keyId,
      algorithm: sealedEmailMessage.algorithm,
      folderId: sealedEmailMessage.folderId,
      previousFolderId: sealedEmailMessage.previousFolderId,
      seen: sealedEmailMessage.seen,
      repliedTo: sealedEmailMessage.repliedTo,
      forwarded: sealedEmailMessage.forwarded,
      direction: sealedEmailMessage.direction,
      state: sealedEmailMessage.state,
      clientRefId: sealedEmailMessage.clientRefId,
      version: sealedEmailMessage.version,
      sortDate: sealedEmailMessage.sortDate,
      createdAt: sealedEmailMessage.createdAt,
      updatedAt: sealedEmailMessage.updatedAt,
      from: [],
      to: [],
      cc: [],
      bcc: [],
      replyTo: [],
      hasAttachments: false,
      status: { type: 'Completed' },
      size: sealedEmailMessage.size,
      encryptionStatus: sealedEmailMessage.encryptionStatus,
      date: undefined,
      emailAliasId: sealedEmailMessage.emailAliasId,
    }

    const status = await this.deviceKeyWorker.keyExists(
      emailMessageEntity.keyId,
      KeyType.KeyPair,
    )

    if (!status) {
      emailMessageEntity.status = {
        type: 'Failed',
        cause: new KeyNotFoundError(),
      }
      return emailMessageEntity
    }

    let json: string
    try {
      const unsealedRFC822Header = await this.deviceKeyWorker.unsealString({
        keyType: KeyType.KeyPair,
        encrypted: sealedEmailMessage.rfc822Header,
        keyId: sealedEmailMessage.keyId,
      })
      json = JSON.parse(unsealedRFC822Header)
    } catch (err: unknown) {
      const error = err as Error
      this.log.error(
        `Unable to parse unsealed RFC822 header details as JSON: ${error.message}`,
      )
      emailMessageEntity.status = {
        type: 'Failed',
        cause: error,
      }
      return emailMessageEntity
    }

    const decoded = EmailHeaderDetailsCodec.decode(json)
    if (isLeft(decoded)) {
      this.log.error(
        `Unable to parse unsealed RFC822 header as header details: ${PathReporter.report(
          decoded,
        ).join(', ')}`,
      )
      emailMessageEntity.status = {
        type: 'Failed',
        cause: new DecodeError(
          'RFC822 header unable to be parsed as header details',
        ),
      }
      return emailMessageEntity
    }

    const parsedRFC822Header: EmailHeaderDetails = decoded.right
    return {
      ...emailMessageEntity,
      ...parsedRFC822Header,
    }
  }

  async subscribeToEmailMessages(
    input: EmailMessageServiceSubscribeToEmailMessagesInput,
  ): Promise<void> {
    // subscribe to email messages created
    this.createSubscriptionManager.subscribe(
      input.subscriptionId,
      input.subscriber,
    )
    // If subscription manager watcher and subscription hasn't been setup yet
    // create them and watch for email message changes per `owner`.
    if (!this.createSubscriptionManager.getWatcher()) {
      this.createSubscriptionManager.setWatcher(
        await this.appSync.onEmailMessageCreated(input.ownerId),
      )

      this.createSubscriptionManager.setSubscription(
        this.setupEmailMessagesCreatedSubscription(),
      )

      this.createSubscriptionManager.connectionStatusChanged(
        ConnectionState.Connected,
      )
    }

    // Subscribe to email messages deleted
    this.deleteSubscriptionManager.subscribe(
      input.subscriptionId,
      input.subscriber,
    )
    // If subscription manager watcher and subscription hasn't been setup yet
    // create them and watch for email message changes per `owner`.
    if (!this.deleteSubscriptionManager.getWatcher()) {
      this.deleteSubscriptionManager.setWatcher(
        await this.appSync.onEmailMessageDeleted(input.ownerId),
      )

      this.deleteSubscriptionManager.setSubscription(
        this.setupEmailMessagesDeletedSubscription(),
      )

      this.deleteSubscriptionManager.connectionStatusChanged(
        ConnectionState.Connected,
      )
    }

    // Subscribe to email messages updated
    this.updateSubscriptionManager.subscribe(
      input.subscriptionId,
      input.subscriber,
    )
    // If subscription manager watcher and subscription hasn't been setup yet
    // create them and watch for email message changes per `owner`.
    if (!this.updateSubscriptionManager.getWatcher()) {
      this.updateSubscriptionManager.setWatcher(
        await this.appSync.onEmailMessageUpdated(input.ownerId),
      )

      this.updateSubscriptionManager.setSubscription(
        this.setupEmailMessagesUpdatedSubscription(),
      )

      this.updateSubscriptionManager.connectionStatusChanged(
        ConnectionState.Connected,
      )
    }
  }

  unsubscribeFromEmailMessages(
    input: EmailMessageServiceUnsubscribeFromEmailMessagesInput,
  ): void {
    this.createSubscriptionManager.unsubscribe(input.subscriptionId)
    this.updateSubscriptionManager.unsubscribe(input.subscriptionId)
    this.deleteSubscriptionManager.unsubscribe(input.subscriptionId)
  }

  private validateDateRange(
    dateRange: EmailMessageDateRange,
  ): EmailMessageDateRangeInput {
    return {
      ...('sortDate' in dateRange && {
        sortDateEpochMs: {
          startDateEpochMs: dateRange.sortDate.startDate.getTime(),
          endDateEpochMs: dateRange.sortDate.endDate.getTime(),
        },
      }),
      ...('updatedAt' in dateRange && {
        updatedAtEpochMs: {
          startDateEpochMs: dateRange.updatedAt.startDate.getTime(),
          endDateEpochMs: dateRange.updatedAt.endDate.getTime(),
        },
      }),
    }
  }

  private onSubscriptionCompleted<
    SubscriptionManagerType extends SubscriptionManager<
      Subscribable,
      EmailMessageSubscriber
    >,
  >(subscriptionManager: SubscriptionManagerType, subscriptionName: string) {
    this.log.info(`completed ${subscriptionName} subscription`)

    subscriptionManager.connectionStatusChanged(ConnectionState.Disconnected)
  }

  private onSubscriptionError<
    SubscriptionManagerType extends SubscriptionManager<
      Subscribable,
      EmailMessageSubscriber
    >,
  >(
    subscriptionManager: SubscriptionManagerType,
    subscriptionName: string,
    error: any,
  ) {
    this.log.info(`failed to update ${subscriptionName} subscription`, {
      error,
    })
    subscriptionManager.connectionStatusChanged(ConnectionState.Disconnected)
  }

  private async onSubscriptionNext<
    SubscriptionType =
      OnEmailMessageDeletedSubscription | OnEmailMessageCreatedSubscription,
  >(
    subscriptionName: string,
    result: SubscriptionResult<SubscriptionType>,
    getData: (data: SubscriptionType) => SealedEmailMessage,
    callback: (emailMessage: EmailMessage) => Promise<void>,
  ) {
    return void (async (
      result: SubscriptionResult<SubscriptionType>,
    ): Promise<void> => {
      this.log.info(`executing ${subscriptionName} subscription`, {
        result,
      })
      if (result.data) {
        const data = getData(result.data)
        if (!data) {
          throw new FatalError(
            `${subscriptionName} subscription response contained error`,
          )
        } else {
          this.log.info(`${subscriptionName} subscription successful`, {
            data,
          })

          const sealedEmailMessageEntity =
            new SealedEmailMessageEntityTransformer().transformGraphQL(data)
          const unsealedEmailMessageEntity = await this.unsealEmailMessage(
            sealedEmailMessageEntity,
          )
          await callback(unsealedEmailMessageEntity)
        }
      }
    })(result)
  }

  private setupEmailMessagesCreatedSubscription():
    ZenObservable.Subscription | undefined {
    const subscription = this.createSubscriptionManager
      .getWatcher()
      ?.subscribe({
        complete: () => {
          this.onSubscriptionCompleted(
            this.createSubscriptionManager,
            'onEmailMessageCreated',
          )
        },
        error: (error) => {
          this.onSubscriptionError(
            this.createSubscriptionManager,
            'onEmailMessageCreated',
            error,
          )
        },
        next: (
          result: SubscriptionResult<OnEmailMessageCreatedSubscription>,
        ) => {
          return void (async (
            result: SubscriptionResult<OnEmailMessageCreatedSubscription>,
          ): Promise<void> => {
            return this.onSubscriptionNext(
              'onEmailMessageCreated',
              result,
              (data) => {
                return data.onEmailMessageCreated
              },
              async (message) =>
                this.createSubscriptionManager.emailMessageCreated(message),
            )
          })(result)
        },
      })
    return subscription
  }

  private setupEmailMessagesDeletedSubscription():
    ZenObservable.Subscription | undefined {
    const subscription = this.deleteSubscriptionManager
      .getWatcher()
      ?.subscribe({
        complete: () => {
          this.onSubscriptionCompleted(
            this.deleteSubscriptionManager,
            'onEmailMessageDeleted',
          )
        },
        error: (error) => {
          this.onSubscriptionError(
            this.deleteSubscriptionManager,
            'onEmailMessageDeleted',
            error,
          )
        },
        next: (
          result: SubscriptionResult<OnEmailMessageDeletedSubscription>,
        ) => {
          return void (async (
            result: SubscriptionResult<OnEmailMessageDeletedSubscription>,
          ): Promise<void> => {
            return this.onSubscriptionNext(
              'onEmailMessageDeleted',
              result,
              (data) => {
                return data.onEmailMessageDeleted
              },
              async (message) => {
                await this.deleteSubscriptionManager.emailMessageDeleted(
                  message,
                )
                await this.emailMessageBodyCache.deleteMessage(message.id)
              },
            )
          })(result)
        },
      })
    return subscription
  }

  private setupEmailMessagesUpdatedSubscription():
    ZenObservable.Subscription | undefined {
    const subscription = this.updateSubscriptionManager
      .getWatcher()
      ?.subscribe({
        complete: () => {
          this.onSubscriptionCompleted(
            this.updateSubscriptionManager,
            'onEmailMessageUpdated',
          )
        },
        error: (error) => {
          this.onSubscriptionError(
            this.updateSubscriptionManager,
            'onEmailMessageUpdated',
            error,
          )
        },
        next: (
          result: SubscriptionResult<OnEmailMessageUpdatedSubscription>,
        ) => {
          return void (async (
            result: SubscriptionResult<OnEmailMessageUpdatedSubscription>,
          ): Promise<void> => {
            return this.onSubscriptionNext(
              'onEmailMessageUpdated',
              result,
              (data) => {
                return data.onEmailMessageUpdated
              },
              async (message) =>
                this.updateSubscriptionManager.emailMessageUpdated(message),
            )
          })(result)
        },
      })
    return subscription
  }

  private async uploadDataToTransientBucket(
    senderEmailAddressId: string,
    data: ArrayBuffer,
  ): Promise<S3EmailObjectInput> {
    const keyPrefix =
      await this.constructS3KeyForEmailAddressId(senderEmailAddressId)
    const id = v4()
    const key = `${keyPrefix}/${id}`
    const bucket = this.emailServiceConfig.transientBucket
    const region = this.emailServiceConfig.region
    const body = new TextDecoder().decode(data)
    await this.s3Client.upload({
      bucket,
      region,
      key,
      body,
    })
    return {
      bucket,
      key,
      region,
    }
  }
}
