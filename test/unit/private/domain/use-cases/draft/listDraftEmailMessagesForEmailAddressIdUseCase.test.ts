/**
 * Copyright © 2025 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  anything,
  capture,
  instance,
  mock,
  reset,
  verify,
  when,
} from 'ts-mockito'
import { v4 } from 'uuid'
import { EmailMessageService } from '../../../../../../src/private/domain/entities/message/emailMessageService'
import { ListDraftEmailMessagesForEmailAddressIdUseCase } from '../../../../../../src/private/domain/use-cases/draft/listDraftEmailMessagesForEmailAddressIdUseCase'
import { stringToArrayBuffer } from '../../../../../../src/private/util/buffer'

describe('ListDraftEmailMessagesForEmailAddressIdUseCase Test Suite', () => {
  const mockEmailMessageService = mock<EmailMessageService>()
  let instanceUnderTest: ListDraftEmailMessagesForEmailAddressIdUseCase

  beforeEach(() => {
    reset(mockEmailMessageService)
    instanceUnderTest = new ListDraftEmailMessagesForEmailAddressIdUseCase(
      instance(mockEmailMessageService),
    )
  })

  it('calls EmailMessageService methods with correct inputs', async () => {
    const id1 = v4()
    const id2 = v4()
    const emailAddressId = v4()
    const drafts = [
      { id: id1, emailAddressId, size: 1, updatedAt: new Date() },
      { id: id2, emailAddressId, size: 2, updatedAt: new Date() },
    ]
    const result = {
      items: drafts,
      nextToken: undefined,
      emailAddressId,
    }
    when(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId(anything()),
    ).thenResolve(result)

    await instanceUnderTest.execute({ emailAddressId })
    verify(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId(anything()),
    ).once()
    const [listResult] = capture(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId,
    ).first()
    verify(mockEmailMessageService.getDraft(anything())).twice()
    const [getDraft1] = capture(mockEmailMessageService.getDraft).first()
    const [getDraft2] = capture(mockEmailMessageService.getDraft).second()

    expect(listResult).toStrictEqual({
      emailAddressId,
      limit: 10,
      nextToken: undefined,
    })
    expect(getDraft1).toStrictEqual({
      id: id1,
      emailAddressId,
      emailAliasId: undefined,
    })
    expect(getDraft2).toStrictEqual({
      id: id2,
      emailAddressId,
      emailAliasId: undefined,
    })
  })

  it('returns results', async () => {
    const id = v4()
    const emailAddressId = v4()
    const rfc822Data = stringToArrayBuffer(v4())
    const listResult = {
      items: [{ id, emailAddressId, size: 1, updatedAt: new Date() }],
      nextToken: undefined,
      emailAddressId,
    }
    const getResult = {
      id,
      emailAddressId,
      size: 1,
      updatedAt: new Date(),
      rfc822Data,
      metadata: {},
    }
    const result = [
      {
        id,
        emailAddressId,
        size: 1,
        updatedAt: new Date(),
        rfc822Data,
        metadata: {},
      },
    ]
    when(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId(anything()),
    ).thenResolve(listResult)
    when(mockEmailMessageService.getDraft(anything())).thenResolve(getResult)
    await expect(
      instanceUnderTest.execute({ emailAddressId }),
    ).resolves.toStrictEqual({ draftMessages: result, nextToken: undefined })
  })

  it('passes limit parameter to service', async () => {
    const emailAddressId = v4()
    const limit = 5
    const listResult = {
      items: [],
      nextToken: undefined,
      emailAddressId,
    }
    when(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId(anything()),
    ).thenResolve(listResult)

    await instanceUnderTest.execute({ emailAddressId, limit })

    const [listInput] = capture(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId,
    ).first()
    expect(listInput).toStrictEqual({
      emailAddressId,
      limit,
      nextToken: undefined,
    })
  })

  it('passes nextToken parameter to service', async () => {
    const emailAddressId = v4()
    const nextToken = 'some-token'
    const listResult = {
      items: [],
      nextToken: undefined,
      emailAddressId,
    }
    when(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId(anything()),
    ).thenResolve(listResult)

    await instanceUnderTest.execute({ emailAddressId, nextToken })

    const [listInput] = capture(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId,
    ).first()
    expect(listInput).toStrictEqual({ emailAddressId, limit: 10, nextToken })
  })

  it('returns nextToken from service', async () => {
    const id = v4()
    const emailAddressId = v4()
    const rfc822Data = stringToArrayBuffer(v4())
    const nextToken = 'next-page-token'
    const listResult = {
      items: [{ id, emailAddressId, updatedAt: new Date() }],
      nextToken,
      emailAddressId,
    }
    const getResult = {
      id,
      emailAddressId,
      updatedAt: new Date(),
      rfc822Data,
      metadata: {},
    }
    when(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId(anything()),
    ).thenResolve(listResult)
    when(mockEmailMessageService.getDraft(anything())).thenResolve(getResult)

    const result = await instanceUnderTest.execute({ emailAddressId })

    expect(result.nextToken).toBe(nextToken)
  })

  it('passes both limit and nextToken parameters', async () => {
    const emailAddressId = v4()
    const limit = 3
    const nextToken = 'previous-token'
    const listResult = {
      items: [],
      nextToken: undefined,
      emailAddressId,
    }
    when(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId(anything()),
    ).thenResolve(listResult)

    await instanceUnderTest.execute({ emailAddressId, limit, nextToken })

    const [listInput] = capture(
      mockEmailMessageService.listDraftsMetadataForEmailAddressId,
    ).first()
    expect(listInput).toStrictEqual({ emailAddressId, limit, nextToken })
  })
})
