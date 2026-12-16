/**
 * Copyright © 2026 Anonyome Labs, Inc. All rights reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import { DefaultLogger } from '@sudoplatform/sudo-common'
import { Sudo, SudoProfilesClient } from '@sudoplatform/sudo-profiles'
import { SudoUserClient } from '@sudoplatform/sudo-user'
import _ from 'lodash'
import {
  DraftEmailMessage,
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
import { arrayBufferToString } from '../../../src/private/util/buffer'
import { provisionEmailAlias } from '../util/provisionEmailAlias'
import { SUCCESS_SIMULATOR_ADDRESS } from '../util/data'

describe('SudoEmailClient listDraftEmailMessagesForEmailAddressId Test Suite', () => {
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
      await instanceUnderTest.listDraftEmailMessagesForEmailAddressId({
        emailAddressId: emailAddress2.id,
      })

    expect(result.items).toHaveLength(0)
  })

  it('lists multiple draft messages across an email address', async () => {
    const result =
      await instanceUnderTest.listDraftEmailMessagesForEmailAddressId({
        emailAddressId: emailAddress.id,
      })

    expect(result.items).toHaveLength(NUMBER_DRAFTS)
    result.items.forEach((d) => {
      const match = draftData.find((data) => data.id === d.id)
      expect(match).toBeDefined()
      expect(match!.updatedAt).toEqual(d.updatedAt)
      expect(match!.emailAddressId).toEqual(d.emailAddressId)
      const draftResDataStr = arrayBufferToString(d!.rfc822Data)
      if (match?.emailAliasId) {
        expect(draftResDataStr).toContain(emailAlias?.aliasAddress)
      } else {
        expect(draftResDataStr).toContain(emailAddress.emailAddress)
      }
      if (draftResDataStr.includes(outNetworkBody)) {
        expect(draftResDataStr).toContain(SUCCESS_SIMULATOR_ADDRESS)
      } else {
        expect(draftResDataStr).toContain(emailAddress2.emailAddress)
      }
    })
  })

  it('supports pagination with limit parameter', async () => {
    const result =
      await instanceUnderTest.listDraftEmailMessagesForEmailAddressId({
        emailAddressId: emailAddress.id,
        limit: 5,
      })

    expect(result.items).toHaveLength(5)
    expect(result.nextToken).toBeDefined()

    const result2 =
      await instanceUnderTest.listDraftEmailMessagesForEmailAddressId({
        emailAddressId: emailAddress.id,
        limit: 15,
        nextToken: result.nextToken,
      })

    // Should only be what's left after the first page
    expect(result2.items).toHaveLength(NUMBER_DRAFTS - 5)
    expect(result2.nextToken).toBeUndefined()

    const firstPageIds = result.items.map((d) => d.id)
    const secondPageIds = result2.items.map((d) => d.id)
    const overlap = firstPageIds.filter((id) => secondPageIds.includes(id))

    expect(overlap).toHaveLength(0)
  })

  it('returns all items across multiple pages', async () => {
    // Fetch all pages
    const allDrafts: any[] = []
    let nextToken: string | undefined = undefined
    const pageSize = 2

    do {
      const page =
        await instanceUnderTest.listDraftEmailMessagesForEmailAddressId({
          emailAddressId: emailAddress.id,
          limit: pageSize,
          nextToken,
        })
      allDrafts.push(...page.items)
      nextToken = page.nextToken
    } while (nextToken)

    expect(allDrafts).toHaveLength(NUMBER_DRAFTS)

    // Verify all IDs are unique
    const uniqueIds = new Set(allDrafts.map((d) => d.id))
    expect(uniqueIds.size).toBe(NUMBER_DRAFTS)
  })
})
