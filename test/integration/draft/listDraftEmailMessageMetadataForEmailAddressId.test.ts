/**
 * Copyright © 2026 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { DefaultLogger } from '@sudoplatform/sudo-common'
import { Sudo, SudoProfilesClient } from '@sudoplatform/sudo-profiles'
import { SudoUserClient } from '@sudoplatform/sudo-user'
import {
  DraftEmailMessage,
  DraftEmailMessageMetadata,
  EmailAddress,
  EmailAlias,
  SudoEmailClient,
} from '../../../src'
import { Rfc822MessageDataProcessor } from '../../../src/private/util/rfc822MessageDataProcessor'
import { delay } from '../../util/delay'
import {
  emailAliasesEnabled,
  setupEmailClient,
  teardown,
} from '../util/emailClientLifecycle'
import { provisionEmailAddress } from '../util/provisionEmailAddress'
import { provisionEmailAlias } from '../util/provisionEmailAlias'
import { SUCCESS_SIMULATOR_ADDRESS } from '../util/data'

describe('SudoEmailClient listDraftEmailMessageMetadataForEmailAddressId Test Suite', () => {
  const log = new DefaultLogger('SudoEmailClientIntegrationTests')

  let instanceUnderTest: SudoEmailClient
  let profilesClient: SudoProfilesClient
  let userClient: SudoUserClient
  let sudo: Sudo
  let sudoOwnershipProofToken: string
  let aliasesEnabled: boolean = false

  let emailAddress: EmailAddress
  let emailAddress2: EmailAddress
  let emailAlias: EmailAlias
  const outNetworkBody = 'unencrypted test draft message'
  const inNetworkBody = 'encrypted test draft message'
  let draftData: DraftEmailMessage[] = []
  const NUMBER_DRAFTS = 6

  beforeAll(async () => {
    const result = await setupEmailClient(log)
    instanceUnderTest = result.emailClient
    profilesClient = result.profilesClient
    userClient = result.userClient
    sudo = result.sudo
    sudoOwnershipProofToken = result.ownershipProofToken
    aliasesEnabled = await emailAliasesEnabled(instanceUnderTest)

    emailAddress = await provisionEmailAddress(
      sudoOwnershipProofToken,
      instanceUnderTest,
    )
    emailAddress2 = await provisionEmailAddress(
      sudoOwnershipProofToken,
      instanceUnderTest,
    )
    if (aliasesEnabled) {
      emailAlias = await provisionEmailAlias(
        sudoOwnershipProofToken,
        instanceUnderTest,
        { realAddress: emailAddress.emailAddress },
      )
    }

    for (let i = 0; i < NUMBER_DRAFTS; i++) {
      const fromAddress =
        aliasesEnabled && i % 3 === 0
          ? emailAlias.aliasAddress
          : emailAddress.emailAddress
      const data = Rfc822MessageDataProcessor.encodeToInternetMessageBuffer({
        from: [{ emailAddress: fromAddress }],
        to: [
          {
            emailAddress:
              i % 2 === 0
                ? SUCCESS_SIMULATOR_ADDRESS
                : emailAddress2.emailAddress,
          },
        ],
        cc: [],
        bcc: [],
        replyTo: [],
        body: i % 2 === 0 ? outNetworkBody : inNetworkBody,
        attachments: [],
      })
      const metadata = await instanceUnderTest.createDraftEmailMessage({
        senderEmailAddressId: emailAddress.id,
        emailAliasId: aliasesEnabled && i % 3 === 0 ? emailAlias.id : undefined,
        rfc822Data: data,
      })
      draftData.push({ ...metadata, rfc822Data: data })
      // delay to avoid hitting request limit
      await delay(10)
    }
  })

  afterAll(async () => {
    draftData = []

    await teardown(
      { emailAddresses: [emailAddress, emailAddress2], sudos: [sudo] },
      { emailClient: instanceUnderTest, profilesClient, userClient },
    )
  })

  it('should return an empty list if no drafts found', async () => {
    const result =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress2.id,
      })

    expect(result.items).toHaveLength(0)
  })

  it('lists multiple draft metadata across an email address', async () => {
    const result =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress.id,
      })

    expect(result.items).toHaveLength(NUMBER_DRAFTS)
    result.items.forEach((m) => {
      const match = draftData.find((data) => data.id === m.id)
      expect(match).toBeDefined()
      expect(match!.updatedAt).toEqual(m.updatedAt)
      expect(match!.emailAddressId).toEqual(m.emailAddressId)
      expect(match!.emailAliasId).toEqual(m.emailAliasId)
    })
  })

  it('lists multiple draft metadata across an email address with pagination', async () => {
    // Get first page with limit of 5
    const firstPage =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress.id,
        limit: 5,
      })

    expect(firstPage.items).toHaveLength(5)
    expect(firstPage.nextToken).toBeDefined()

    // Get second page
    const secondPage =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress.id,
        limit: 5,
        nextToken: firstPage.nextToken,
      })

    expect(secondPage.items).toHaveLength(NUMBER_DRAFTS - 5)
    expect(secondPage.nextToken).toBeUndefined()

    // Verify all items are unique
    const allItems = [...firstPage.items, ...secondPage.items]
    const uniqueIds = new Set(allItems.map((item) => item.id))
    expect(uniqueIds.size).toBe(NUMBER_DRAFTS)
    expect(allItems).toHaveLength(NUMBER_DRAFTS)

    allItems.forEach((m) => {
      const match = draftData.find((data) => data.id === m.id)
      expect(match).toBeDefined()
      expect(match!.updatedAt).toEqual(m.updatedAt)
      expect(match!.emailAddressId).toEqual(m.emailAddressId)
    })
  })

  it('should use default limit when no limit specified', async () => {
    const result =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress.id,
      })

    // Should return all drafts (default limit is 10, which is >= NUMBER_DRAFTS)
    expect(result.items).toHaveLength(NUMBER_DRAFTS)
    expect(result.nextToken).toBeUndefined()
  })

  it('should handle limit greater than total items', async () => {
    const result =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress.id,
        limit: 100,
      })

    expect(result.items).toHaveLength(NUMBER_DRAFTS)
    expect(result.nextToken).toBeUndefined()
  })

  it('should handle pagination with limit of 1', async () => {
    // Get first item
    const firstPage =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress.id,
        limit: 1,
      })

    expect(firstPage.items).toHaveLength(1)
    expect(firstPage.nextToken).toBeDefined()

    // Get second item
    const secondPage =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress.id,
        limit: 1,
        nextToken: firstPage.nextToken,
      })

    expect(secondPage.items).toHaveLength(1)
    expect(secondPage.nextToken).toBeDefined()

    // Get third item
    const thirdPage =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress.id,
        limit: 1,
        nextToken: secondPage.nextToken,
      })

    expect(thirdPage.items).toHaveLength(1)
    expect(thirdPage.nextToken).toBeDefined()

    // Verify all items are unique
    const allItems = [
      ...firstPage.items,
      ...secondPage.items,
      ...thirdPage.items,
    ]
    const uniqueIds = new Set(allItems.map((item) => item.id))
    expect(uniqueIds.size).toBe(3)
  })

  it('should paginate through all items consistently', async () => {
    // Paginate through all items with limit of 2
    const allPaginatedItems: DraftEmailMessageMetadata[] = []
    let nextToken: string | undefined = undefined
    let pageCount = 0
    const pageSize = 2

    do {
      const page =
        await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
          emailAddressId: emailAddress.id,
          limit: pageSize,
          nextToken,
        })

      allPaginatedItems.push(...page.items)
      nextToken = page.nextToken
      pageCount++

      // Sanity check to prevent infinite loops
      expect(pageCount).toBeLessThan(10)
    } while (nextToken)

    // Verify we got all items
    expect(allPaginatedItems).toHaveLength(NUMBER_DRAFTS)

    // Verify all items are unique
    const uniqueIds = new Set(allPaginatedItems.map((item) => item.id))
    expect(uniqueIds.size).toBe(NUMBER_DRAFTS)

    // Verify all expected items are present
    allPaginatedItems.forEach((m) => {
      const match = draftData.find((data) => data.id === m.id)
      expect(match).toBeDefined()
      expect(match!.updatedAt).toEqual(m.updatedAt)
      expect(match!.emailAddressId).toEqual(m.emailAddressId)
    })
  })
  it('should return empty result with pagination parameters when no drafts exist', async () => {
    const result =
      await instanceUnderTest.listDraftEmailMessageMetadataForEmailAddressId({
        emailAddressId: emailAddress2.id,
        limit: 5,
      })

    expect(result.items).toHaveLength(0)
    expect(result.nextToken).toBeUndefined()
  })
})
