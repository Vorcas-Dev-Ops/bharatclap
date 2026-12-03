# Migration reconciliation — `bharatclap_migration_test`

Generated 2026-11-23T14:48:00.638Z by `scripts/migration-verify.js`.

| Files | Ledger rows | Fully present | Partial | Absent | Data-only | Recorded |
|---|---|---|---|---|---|---|
| 77 | 16 | 69 | 5 | 2 | 1 | 16 |

**Checksum divergence:** `045_number_masking.sql`, `050_admin_assignment_history.sql`

| File | Objects | Missing | Verdict | Ledger | Checksum |
|---|---|---|---|---|---|
| `000_extensions.sql` | 2/2 | — | P | missing | `2fe98d8630ae` |
| `001_auth.sql` | 201/205 | ix_address_location on auth.addresses<br>ix_locations_geo on auth.locations<br>auth.addresses.location<br>auth.locations.location | DIV | missing | `b792c5013b15` |
| `002_catalog.sql` | 198/198 | — | P | missing | `7d001bac5737` |
| `003_booking.sql` | 346/346 | — | P | missing | `4c2594a14f6e` |
| `004_provider.sql` | 546/551 | ix_provider_location on provider.providers<br>ix_provider_loc_geo on provider.provider_locations<br>provider.providers.live_location<br>provider.provider_locations.location<br>provider.provider_location_history.location | DIV | missing | `21686a5d8dd3` |
| `005_payment.sql` | 215/215 | — | P | missing | `a740b06fffb4` |
| `005b_accounting.sql` | 39/39 | — | P | missing | `f0ad4d8d34dc` |
| `006_notification.sql` | 31/31 | — | P | missing | `b916536df3cb` |
| `007_migration_infra.sql` | 43/43 | — | P | missing | `2fd5882805a4` |
| `008_cross_schema_fks.sql` | 71/71 | — | P | missing | `bb3cce19e210` |
| `008b_legacy_indexes.sql` | 72/72 | — | P | missing | `88426bee331f` |
| `009_immutability_triggers.sql` | 21/21 | — | P | missing | `ba27246752ec` |
| `010_updated_at_triggers.sql` | 81/81 | — | P | missing | `a142a75a337e` |
| `011_seed_accounts.sql` | 1/1 | — | P | missing | `11d3213694fb` |
| `012_roles_permissions.sql` | 8/8 | — | P | missing | `10edabb38e15` |
| `013_banner_management.sql` | 2/2 | — | P | missing | `7c2026d9b39c` |
| `013_schema_migrations.sql` | 5/5 | — | P | missing | `c078f4e8e7b2` |
| `014_starter_kit_enrichment.sql` | 1/1 | — | P | missing | `ec1c5a5937ab` |
| `015_link_provider_services.sql` | 1/1 | — | P | missing | `afb580b2251c` |
| `016_provider_lifecycle_flow.sql` | 1/1 | — | P | missing | `640b8ea7cc65` |
| `017_provider_canonical_lifecycle.sql` | 1/1 | — | P | missing | `a944a19c9e56` |
| `018_kit_collection_flow.sql` | 13/14 | — | P | missing | `19a7f301dd4e` |
| `019_add_expires_at_to_job_requests.sql` | 2/2 | — | P | missing | `030c473c58a2` |
| `020_kit_collection_audit_and_hardening.sql` | 13/13 | — | P | missing | `9260240a7f4b` |
| `021_payment_idempotency_and_orders.sql` | 4/4 | — | P | missing | `dd633c23ce4f` |
| `022_webhook_idempotency_and_order_cleanup.sql` | 8/8 | — | P | missing | `ae3c66d6b06a` |
| `023_refresh_token_rotation_idempotency.sql` | 2/2 | — | P | missing | `542020fa773b` |
| `024_global_mobile_uniqueness.sql` | 4/4 | — | P | missing | `c98b62bcdc5c` |
| `025_dispatch_concurrency_hardening.sql` | 2/2 | — | P | missing | `a84d4e8d1dcd` |
| `026_financial_integrity_phase1.sql` | 2/2 | — | P | missing | `b6a1b1e78928` |
| `027_financial_integrity_phase5_6.sql` | 2/2 | — | P | missing | `f207201cdedc` |
| `028_refund_event_outbox.sql` | 22/22 | — | P | missing | `ae31c8e94c88` |
| `029_banner_colors_and_website.sql` | 2/2 | — | P | missing | `64da71fec17d` |
| `030_banner_template_config.sql` | 1/1 | — | P | missing | `66e62760cc62` |
| `031_notification_management.sql` | 33/33 | — | P | missing | `255381219390` |
| `032_notification_deliveries_and_idempotency.sql` | 27/27 | — | P | missing | `f4b50e6d29b1` |
| `033_performance_indexes.sql` | 21/21 | — | P | missing | `91fd88e88699` |
| `034_payout_and_ledger_hardening.sql` | 4/4 | — | P | missing | `1f9539fe1412` |
| `035_admin_sessions_and_revocation_reason.sql` | 31/31 | — | P | missing | `af488c00f0c0` |
| `036_provider_bank_account_encrypted.sql` | 1/1 | — | P | missing | `8cf0dd2caa84` |
| `037_gps_staleness_and_hold_release.sql` | 2/2 | — | P | missing | `fbaaa52ef68a` |
| `038_harden_pricing_quotes.sql` | 2/2 | — | P | missing | `0f9b994ef60b` |
| `038b_pricing_quotes_indexes.sql` | 2/2 | — | P | missing | `bff236ba72c7` |
| `039_statutory_rates_and_welfare_levies.sql` | 24/24 | — | P | missing | `0fd353779758` |
| `040_unified_fee_rules_and_approval_engine.sql` | 72/72 | — | P | missing | `7d12948d6302` |
| `041_serviceability_engine.sql` | 38/38 | — | P | recorded | `2df2e03af0ca` |
| `042_category_slug_soft_delete_index.sql` | 1/1 | — | P | missing | `4211da708a8b` |
| `043_booking_and_settlement_statutory_snapshot.sql` | 2/2 | — | P | recorded | `56a758c3a3ef` |
| `044_add_provider_last_active_at.sql` | 2/2 | — | P | missing | `47ac867511fe` |
| `045_number_masking.sql` | 39/41 | ix_logs_started_at on masking.call_logs<br>call_sessions_booking_id_fkey | DIV | **MISMATCH** | `1f3e4e0cb113` |
| `046_masking_number_cooling.sql` | 0/2 | masking.virtual_numbers.released_at<br>ix_vn_allocatable on masking.virtual_numbers | X | missing | `2cc5af8778ef` |
| `046_seed_bengaluru_locations.sql` | 1/1 | — | P | missing | `771c26232ef9` |
| `047_cod_dispatch_enforcement.sql` | 3/3 | — | P | missing | `a09a6e2d1787` |
| `048_provider_onboarding_persistence.sql` | 4/4 | — | P | missing | `8de6ce2c724a` |
| `049_kyc_rejection_reason.sql` | 1/1 | — | P | missing | `36ac57b818f3` |
| `050_admin_assignment_history.sql` | 26/26 | — | P | **MISMATCH** | `59e2c8d2f4f1` |
| `051_cod_remit_reconcile_audit.sql` | 2/2 | — | P | recorded | `82cc761f1153` |
| `052_booking_order_description.sql` | 1/1 | — | P | missing | `48e13048f80a` |
| `052_payment_settlement_remediation.sql` | 4/52 | provider.provider_collection_vpas<br>provider.settlement_batches<br>provider.provider_settlements.batch_id<br>accounting.journal_entries.idempotency_key<br>payment.cash_remittances.utr<br>booking.booking_payment_collections.provider_collection_id<br>payment.provider_collections.confirmed_at<br>provider.provider_settlements.collection_id<br>ux_collection_vpa_verified on provider.provider_collection_vpas<br>ux_collection_vpa_hash on provider.provider_collection_vpas<br>ix_collection_vpa_provider on provider.provider_collection_vpas<br>ix_settlement_batch on provider.provider_settlements<br>ux_journal_idempotency on accounting.journal_entries<br>ix_journal_settlement on accounting.journal_entries<br>ux_remittance_collection on payment.cash_remittances<br>ux_remittance_utr on payment.cash_remittances<br>ix_remittance_provider on payment.cash_remittances<br>ux_bpc_provider_collection on booking.booking_payment_collections<br>ix_provider_collection_booking on payment.provider_collections<br>trg_updated_collection_vpa<br>fk_collection_vpa_provider<br>fk_settlement_batch<br>provider.provider_collection_vpas.id<br>provider.provider_collection_vpas.provider_id<br>provider.provider_collection_vpas.vpa<br>provider.provider_collection_vpas.vpa_hash<br>provider.provider_collection_vpas.status<br>provider.provider_collection_vpas.verification_ref<br>provider.provider_collection_vpas.verification_note<br>provider.provider_collection_vpas.verified_at<br>provider.provider_collection_vpas.created_at<br>provider.provider_collection_vpas.updated_at<br>provider.settlement_batches.id<br>provider.settlement_batches.batch_ref<br>provider.settlement_batches.period_start<br>provider.settlement_batches.period_end<br>provider.settlement_batches.total_partners<br>provider.settlement_batches.total_settlements<br>provider.settlement_batches.total_payable<br>provider.settlement_batches.total_cod_offset<br>provider.settlement_batches.total_deductions<br>provider.settlement_batches.successful_payouts<br>provider.settlement_batches.failed_payouts<br>provider.settlement_batches.status<br>provider.settlement_batches.created_by<br>provider.settlement_batches.details<br>provider.settlement_batches.started_at<br>provider.settlement_batches.completed_at | DIV | missing | `e76a0330b82c` |
| `053_notification_receipts_and_campaign_hardening.sql` | 16/16 | — | P | missing | `de338a9b12ad` |
| `053_scheduled_booking_saga.sql` | 21/21 | — | P | missing | `c2ad1a7968a3` |
| `054_system_logs_and_uuid_helpers.sql` | 21/21 | — | P | recorded | `c01d1bf55635` |
| `055_admin_2fa_hardening_and_handover.sql` | 19/19 | — | P | recorded | `c602998c5612` |
| `056_restore_postgis_location_columns.sql` | 1/10 | auth.addresses.location<br>auth.locations.location<br>provider.providers.live_location<br>provider.provider_locations.location<br>provider.provider_location_history.location<br>ix_address_location on auth.addresses<br>ix_locations_geo on auth.locations<br>ix_provider_location on provider.providers<br>ix_provider_loc_geo on provider.provider_locations | DIV | missing | `8c7135bda73e` |
| `057_admin_role_default_and_wildcard_grants.sql` | 0/1 | — | X | missing | `8465783c6e7d` |
| `058_admin_password_reset.sql` | 11/11 | — | P | missing | `d4a10fdad2a4` |
| `059_recurring_plans.sql` | 42/42 | — | P | recorded | `62f2ade80c09` |
| `060_booking_amendments.sql` | 54/54 | — | P | recorded | `99ef61fb3780` |
| `061_recurring_amendment_triggers_constraints.sql` | 14/14 | — | P | recorded | `0eb8cb5a019c` |
| `062_recurring_finalization.sql` | 7/7 | — | P | recorded | `2ecd5fe66763` |
| `063_recurring_per_occurrence_price.sql` | 2/2 | — | P | recorded | `78cdfd3fecc4` |
| `064_catalog_pricing_model.sql` | 15/15 | — | P | recorded | `864b6dd1cd58` |
| `065_onsite_verification_repricing.sql` | 46/46 | — | P | recorded | `1e9896eb99ec` |
| `066_admin_verification_override.sql` | 15/15 | — | P | missing | `c2ab782fb1e8` |
| `067_face_verification_privacy.sql` | 19/19 | — | P | missing | `cf8aeea967f2` |
| `068_scope_change_amendment_pricing.sql` | 12/12 | — | P | recorded | `944f3b8fcf2e` |
| `069_amendment_status_event_width.sql` | 0/0 | — | D | recorded | `ce6232b9711d` |
