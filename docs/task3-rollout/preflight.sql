-- TASK3 production PREFLIGHT. Strictly read-only: one DO block, no writes, no temp objects.
--
--   psql -v ON_ERROR_STOP=1 -f preflight.sql          (run against the database; applies nothing)
--
-- It compares the live public schema with the baseline the TASK3 migrations were built against
-- (the repository state without TASK3: an md5 of every function body, every table's column
-- signature, and the trigger names; Belehrungen objects are excluded because that module is
-- deployed separately). It STOPS (raises an exception) when
--   * any TASK3 object already exists (partly or fully applied),
--   * an object of the baseline is missing, or its definition differs,
--   * an object exists that the baseline does not know (other than the known allowance below).
-- Passing means: the eight functions the TASK3 migrations replace, and everything they depend on, are
-- exactly what the migrations were generated from. Do NOT apply any migration if it fails.
--
-- The baseline is tied to the repository state it was generated from (see docs/task3-rollout/README.md);
-- if main gains other non-Belehrungen migrations before the rollout, regenerate it.
-- Known allowance: rls_auto_enable() exists in production only (Supabase platform helper).

do $preflight$
declare
  v_bad text;
begin
  select string_agg(x, E'\n') into v_bad from (
    select 'TASK3 object already present: ' || o as x
    from (values
      ('applicant_operational_outcomes'), ('applicant_operational_events'), ('applicant_archives'),
      ('applicant_archive_events'), ('applicant_lifecycle_settings'), ('applicant_lifecycle_job_runs')
    ) t(o)
    where to_regclass('public.' || o) is not null
    union all
    select 'TASK3 function already present: ' || p.oid::regprocedure::text
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in (
      'office_set_applicant_operational_outcome', 'office_get_applicant_operational_states',
      'internal_applicant_export_state', 'guard_applicant_operational_outcome_not_set',
      'internal_archive_applicant', 'office_restore_applicant', 'office_list_archived_applicants',
      'office_get_archive_states', 'internal_run_applicant_auto_archive',
      'internal_applicants_due_for_auto_archive', 'internal_applicant_has_unresolved_partial_export'
    )
  ) s;
  if v_bad is not null then
    raise exception E'PREFLIGHT FAILED (TASK3 already applied?):\n%', v_bad;
  end if;

  with expected(kind, name, md5) as (
    values
    ('F', 'activate_receipt_rollout()', '2585ca7a0c4d3e7dc607c821dc34b2ce'),
    ('F', 'applicant_has_open_document_request(uuid,uuid)', '0aacc0d1a2518ab8a5f719510d17891c'),
    ('F', 'applicant_manually_closed_requirement_ids(uuid)', 'fb679ba17ebc322b0cfff7e00f9dd3ca'),
    ('F', 'applicant_open_document_request_requirement_ids(uuid)', 'ba3c7007595447451fbf7178d6f92311'),
    ('F', 'applicant_required_documents_verified(uuid)', 'ec3647dbe7eab338be59f9607eb92a97'),
    ('F', 'assert_applicant_in_progress(uuid)', 'eef4909199df123c007987fc0be3accd'),
    ('F', 'authorize_historical_receipt_generation(uuid,uuid,text)', '69b7ad00c379d54f2d462a336bd57b74'),
    ('F', 'automatic_reminder_claim_staleness_threshold()', '18c406f80ec9ef564c73399f4476e5cd'),
    ('F', 'claim_automatic_document_reminder(uuid,text,text,text[])', 'b9f6fdc88b3de00a9fa27356a7162df5'),
    ('F', 'claim_submission_receipt_generation(uuid,boolean)', 'ec9b658b38e4f37221eaaa06cb064a4e'),
    ('F', 'claim_zvoove_invitation(uuid)', 'a3dc75b21280a30f5662033f1eaaced3'),
    ('F', 'clear_onboarding_suppression_on_submit()', '291cccc28c19bb25402a5046256171fa'),
    ('F', 'complete_applicant_nachreichung(uuid)', '0482ae848588b5ee01ec64f02ccf81c1'),
    ('F', 'complete_documents_step(uuid)', 'dfffe99d7d58b0ad114943e59c9f9eba'),
    ('F', 'confirm_document_replacement(uuid,uuid,uuid)', '298f9a9331e5b79b14a6d898acfcc632'),
    ('F', 'confirm_document_upload(uuid,uuid)', 'b06393a32fe707fc6acce13801d46e39'),
    ('F', 'consume_applicant_recovery_token(text,uuid,text)', '4177454a46f8afb9e9bff4381fc54fc8'),
    ('F', 'create_applicant_recovery_token(text,text,timestamp with time zone)', 'a0680b8e7cc5d546743a99a0e8dffb6f'),
    ('F', 'create_applicant_reminder_recovery_token(uuid,text,timestamp with time zone)', '64bcae36fa6868df7889ffa42bca33f6'),
    ('F', 'create_applicant_session(text,text,text,uuid)', '7a95114bfc828d38248842e890177951'),
    ('F', 'create_zvoove_invitation_attempt(uuid,uuid,text,timestamp with time zone)', '1d68bf06fcbba37882d110671486b8cb'),
    ('F', 'delete_applicant_after_storage_cleanup(uuid)', '8357a080be22c274ee4fcceca2444490'),
    ('F', 'derive_is_eu_citizen_from_nationality(text)', '526099e2808520ec3a0a1f2b70598df3'),
    ('F', 'derive_missing_bank_identification(uuid,text,text,text,text,text)', 'f3098dc6e9d23b49171119e02a48dc09'),
    ('F', 'fail_submission_receipt_generation(uuid,uuid,text)', '41f49884a83e3e1100093f9e8d213ad2'),
    ('F', 'finalize_automatic_document_reminder(uuid,text,text,uuid)', 'c1c4f6dd75e0ab1c482e90091d5ab198'),
    ('F', 'finalize_combined_automatic_document_reminders(uuid,uuid,text,uuid)', 'b272ff6267696550d4764e544560c73a'),
    ('F', 'finalize_document_rejection_notification(uuid,text,uuid)', '29eaf49b9852a7911576db4d74964d69'),
    ('F', 'finalize_submission_receipt(uuid,uuid,text,text,integer,text)', '545bee62e11c9429538a6592b8b6b922'),
    ('F', 'finalize_zvoove_invitation_attempt(uuid,uuid,text,text)', '592bfc6afe12cfe22853cadf517380dd'),
    ('F', 'finalize_zvoove_invitation_blocked(uuid,uuid,text)', '450b057fac89dda96cffe535f34344d1'),
    ('F', 'get_applicant_nachreichung_state(uuid)', '4cb4a9b6b3aa4cad7c2ee91f49c60ce1'),
    ('F', 'get_applicant_submission_for_receipt(uuid)', '557f47b280ca13d3abce4e1e418aaa18'),
    ('F', 'get_document_completion(uuid)', '85abd1b1b0e2b76a94bf0e4ce158f3b4'),
    ('F', 'guard_applicant_change_history_immutable()', 'a1ff23985fa0f587601310f8964ba235'),
    ('F', 'guard_applicant_onboarding_not_suppressed()', 'e48671c12ef9b3bc07a286ea3d4c6d44'),
    ('F', 'guard_receipt_rollout_immutable()', 'b306809fdeef54fcf5f34018351d60b7'),
    ('F', 'guard_submission_evidence_immutable()', '244d4c4707da4f32d6009e6ede4a24ed'),
    ('F', 'guard_submission_receipt_immutable()', '7c981413645bf552966458c5af064812'),
    ('F', 'information_request_lookup(text)', '003c7251f849cc74b7b6eda0330c427d'),
    ('F', 'information_request_submit_answer(text,text)', 'd2743a0dee2e942a3b3785f02693fb27'),
    ('F', 'internal_applicant_profiles_bank_binding()', '068cfea9a67e89ce53719937876e7860'),
    ('F', 'internal_bank_identification_describes_iban(text,text,text)', '44103a622de800fbb8efdc017dc41a56'),
    ('F', 'internal_berlin_date(timestamp with time zone)', '048033d7b36a6cc0aeae4a6bb0ffc47b'),
    ('F', 'internal_berlin_today()', 'cf5d9e3207ea71a78271d5dbc5108fff'),
    ('F', 'internal_build_submission_snapshot(uuid,text,timestamp with time zone,boolean,boolean,boolean,text,uuid,text)', '0a24c8ed09f89c96c32cb44bb856115a'),
    ('F', 'internal_document_lohn_rejected(uuid)', '8efca75201ac2f97b0aa2080bc1eaaf8'),
    ('F', 'internal_employment_answers_complete(uuid,date)', 'c006769453537503e0e14491ef8936cb'),
    ('F', 'internal_employment_submission_ready_today(uuid,date)', 'd88edf16d799f9cd491c6c0b91cdbf7d'),
    ('F', 'internal_information_request_assert_scope(uuid,uuid,branch_enum)', 'de6f5e97d05ca6eda3ef57e40aaba9df'),
    ('F', 'internal_information_request_expire_stale_deliveries(uuid)', '0f2391712481117a6382f6cb99ac7e9d'),
    ('F', 'internal_is_valid_iban(text)', '4e9ba517aeed9b17f9c4234bb692aa54'),
    ('F', 'internal_is_valid_social_security_number(text)', 'fbb97ffd833be4980e16aa44f793acc4'),
    ('F', 'internal_is_valid_tax_id(text)', 'bce1fe0d31ee7d97984584403736c4aa'),
    ('F', 'internal_list_automatic_reminder_candidates(text)', '77cb7805d260262f69706c302f521e55'),
    ('F', 'internal_lohn_review_document_set(uuid)', '0016f15a383cd19a45650d9f2ef38335'),
    ('F', 'internal_lohn_review_states(branch_enum)', '8d570f980d0c8caa23ed71641c8851cb'),
    ('F', 'internal_lohn_user_branch(uuid)', '5a15eed96455de774bc2b3e1b5e4d975'),
    ('F', 'internal_mask_last4(text)', '64b93a0226880d2096ca16903e9d41b5'),
    ('F', 'internal_nachreichung_activity_at(uuid)', '3f4bf8daecf2e257aea66aa8e207b531'),
    ('F', 'internal_prior_agency_window_start(date)', '5c722f388d828d68f70cdf5b9912888e'),
    ('F', 'internal_receipt_generation_allowed(uuid)', '93fc2a9681eb2e2a559b8fe19c35a8a8'),
    ('F', 'internal_reclaim_rejection_notification(uuid)', 'b6bfa84bd018b675addff5455c79ac36'),
    ('F', 'internal_requirement_manually_closed(uuid)', 'b4ba6bcc320b1f402b9611aeed78044f'),
    ('F', 'internal_review_fingerprint(text[])', '58f9b0b8d1123024124d36c6dd6c4daa'),
    ('F', 'internal_snapshot_fill(text,text,text)', '6bf340eed9b0fc116bf1ce809ce4e023'),
    ('F', 'internal_snapshot_iso(timestamp with time zone)', '35ea6c1380d67977798b0fc8a856b82a'),
    ('F', 'internal_snapshot_rule_holds(jsonb,jsonb)', '123cbb1aeeb29567788e2164c9662bc3'),
    ('F', 'internal_staff_authorize(uuid,text,uuid)', '751a7f3b7136f1de08a8e3c9bf159169'),
    ('F', 'internal_staff_edit_block_reason(uuid,text)', '994bc77d4c36a1e8fc995b2a19a3571e'),
    ('F', 'internal_staff_json_bool(jsonb,text)', '7df3b242ab42c7288bc2988fa04478da'),
    ('F', 'internal_staff_json_date(jsonb,text)', '8c879e78d2d8db17191ce7062453b0f0'),
    ('F', 'internal_staff_json_int(jsonb,text)', '3f946fcf9430bedfaf0c3ba1f608c516'),
    ('F', 'internal_staff_json_text(jsonb,text)', 'cc4d2b35c952696e9007330d4318de49'),
    ('F', 'internal_staff_section_keys(text)', '4467a46d649ec00e35235c2777263c4c'),
    ('F', 'internal_submission_receipt_view(uuid)', 'c5b2b33f33d98ac8abe38d9fc916f9b7'),
    ('F', 'internal_submit_applicant_onboarding(uuid,boolean,boolean,boolean,text,text,text,uuid,text)', 'b167bce81228efc11b5ab6162e4b7f0b'),
    ('F', 'is_retired_document_type(text)', 'c43636d6ba24c2504020dee0b68e5344'),
    ('F', 'list_submission_receipts_needing_generation(integer,uuid[])', 'a316dc6c17409b55b93ffe10ff70d2d4'),
    ('F', 'lohn_check_document(uuid,uuid,uuid)', 'b735d33a5715099fa69fc3a75929f617'),
    ('F', 'lohn_complete_applicant_review(uuid,uuid,uuid[])', 'bb5dadefc3b51e22264847f199af97ae'),
    ('F', 'lohn_get_applicant_bank(uuid,uuid)', '205f2131d32bee5997cda1633a87ae2e'),
    ('F', 'lohn_get_applicant_profile(uuid,uuid)', 'ea1154242638d6e8b63f05ab357fe704'),
    ('F', 'lohn_get_applicant_review(uuid,uuid)', '71b5c63ff31435ad432e1493cd31d7af'),
    ('F', 'lohn_get_document_storage_path(uuid,uuid,uuid)', '73b36a85e248b7dd54785c2e79ae907f'),
    ('F', 'lohn_get_review_counts(uuid)', '52596af2d25c9bd527457e662366ddf8'),
    ('F', 'lohn_get_review_documents(uuid,uuid)', '21b91b06db84326443aa793f27216c41'),
    ('F', 'lohn_get_review_progress(uuid,uuid)', 'b21f813311c43cd3ce8683e30b95295a'),
    ('F', 'lohn_get_submission_receipt(uuid,uuid)', '17ba93b3fd87532d111d62102ae6b6ea'),
    ('F', 'lohn_list_reviews(uuid,text,integer,integer)', '69ba7bdbf53a2e68aaaab9b026c8c9c0'),
    ('F', 'lohn_reject_document_and_request_replacement(uuid,uuid,uuid,text)', 'f0be13cd1593ab196f44bb1cccf4d0f6'),
    ('F', 'lohn_retry_rejection_notification(uuid,uuid,uuid)', 'a7e2e9b56305d3afbcfb317b048a1f5b'),
    ('F', 'office_claim_information_request_redelivery(uuid,uuid,uuid,branch_enum,text,timestamp with time zone)', 'cc2a8a4c104fa7773568c901ced444f0'),
    ('F', 'office_claim_invitation_reminder(uuid,uuid,branch_enum,text,timestamp with time zone)', 'caae6db282d471c9dffc0c261f147f05'),
    ('F', 'office_complete_document_requirement(uuid,uuid,uuid,branch_enum)', '172648a25ead6ed0151cb79fcb911a78'),
    ('F', 'office_correct_applicant_email(uuid,text,uuid,branch_enum)', '704b6df9cd742704c422c20c6728eb32'),
    ('F', 'office_correct_zvoove_inbound_email(uuid,text,uuid,branch_enum)', 'b8e0d7576ea3baed703e06dbe51c46e4'),
    ('F', 'office_create_information_request(uuid,uuid,branch_enum,text,text,text,timestamp with time zone)', '0e88d35542afcef86f8717b5f25e9f65'),
    ('F', 'office_dismiss_zvoove_inbound_candidate(uuid,uuid,branch_enum)', '5940fa569c275fd85ce96594d980d87d'),
    ('F', 'office_finalize_information_request_delivery(uuid,uuid,text,text,text)', '416b062c9b01d4d72728bdfa5c7ce6ef'),
    ('F', 'office_finalize_invitation_reminder(uuid,uuid,text)', '7fa4c7e4c0a98e7a96b03070cf0b6673'),
    ('F', 'office_get_applicant_bank(uuid,branch_enum)', '8bed8202a9ab49416da0017627e5dea4'),
    ('F', 'office_get_applicant_detail(uuid,branch_enum)', 'f005f7bd5b80d142e86ba48e55314674'),
    ('F', 'office_get_applicant_detail_v2(uuid,branch_enum)', 'aea593d4de5b4e07ef1cec7dffcaf49f'),
    ('F', 'office_get_applicant_document_history(uuid,branch_enum)', '89dac87f23c585445c459f82906a0b4b'),
    ('F', 'office_get_applicant_document_reminders(uuid,branch_enum)', 'd5fe7c183fc7cce5f2d0300f6c008904'),
    ('F', 'office_get_applicant_documents(uuid,branch_enum)', 'c034a7ce22582189c6d21fa7b7d62e46'),
    ('F', 'office_get_applicant_export_history(uuid,branch_enum)', '0cae4c0559924e466393b149eeb22234'),
    ('F', 'office_get_applicant_information_requests(uuid,branch_enum)', '1f654d4dc5332f1c0cfac0c3c86bfa92'),
    ('F', 'office_get_applicant_workflow(uuid,branch_enum)', 'a69495c179703eaa473658011325eb14'),
    ('F', 'office_get_applicant_workflow_history(uuid,branch_enum)', '7dfbd7091bdf19af9b6937f02e827d57'),
    ('F', 'office_get_dashboard_summary(branch_enum)', 'dfb0f86753dea8e099dca2d0550628f0'),
    ('F', 'office_get_document_export_states(uuid,branch_enum)', 'afe789fa44ba4c3960630781194e101f'),
    ('F', 'office_get_document_update_queue(branch_enum)', '56e0c553bc5fdde80e4d6e1c90a1c623'),
    ('F', 'office_get_submission_receipt(uuid,branch_enum)', '7d94ecca84bcde8b7c604227b4192bda'),
    ('F', 'office_get_zvoove_export_attempt(uuid,branch_enum)', '1da6ac4ff068ae6fcc8e40d73b706138'),
    ('F', 'office_list_applicants(text,applicant_status_enum,current_status_enum,integer,integer,text,text,text[],branch_enum)', '3fbcc14056a5ca7e94ce5ef9352e214f'),
    ('F', 'office_list_document_reminder_history(integer,integer,branch_enum)', 'f669b50c66208e4ea1b1b1ded51c10be'),
    ('F', 'office_list_export_activity(integer,integer,branch_enum)', '12da870018872b5e3db1ed758aefa8ca'),
    ('F', 'office_list_export_history(integer,integer,branch_enum)', 'f4847b59f73653e561f096ff34262176'),
    ('F', 'office_list_unsent_rejection_notifications(uuid,branch_enum)', 'ce3382f0e46aab8c7a3dd8a41f79bcbf'),
    ('F', 'office_list_zvoove_invitations(text,text,integer,integer,branch_enum,text)', 'd2bb8a42933b26f32ec96622a683db1b'),
    ('F', 'office_normalize_phone_national(text)', '8106c411e1e9c7fac73e6c5a38760f66'),
    ('F', 'office_not_attended_states(uuid[])', '77d22b723714bc6b3034db240c3607a5'),
    ('F', 'office_record_applicant_export(uuid,uuid,text,branch_enum)', '7313ae718cdbc507e6865f89882fb4cb'),
    ('F', 'office_record_batch_applicant_export(uuid[],uuid,text,branch_enum)', 'f601d48130fad74dae3fe6e683c546bc'),
    ('F', 'office_record_document_reminder(uuid,uuid,text,text,text[],uuid,branch_enum)', '203e494e558a5c2eb44ccada7d34739e'),
    ('F', 'office_reject_applicant_document(uuid,uuid,uuid,text,branch_enum)', 'd564b1c8c27b37fab291bf9b63d9e570'),
    ('F', 'office_reject_document_and_request_replacement(uuid,uuid,uuid,text,branch_enum)', '0e0e7f804982ef10d1cbd6e2d51b929a'),
    ('F', 'office_release_zvoove_inbound_candidate(uuid,uuid,branch_enum)', 'b913e8a95982bd55fe3b721c5cfe7cf4'),
    ('F', 'office_request_zvoove_invitation_resend(uuid,uuid,branch_enum)', '9188a1f8db25ea3bdfcb389b6267d7f4'),
    ('F', 'office_resolve_information_request(uuid,uuid,uuid,branch_enum)', '8ef2256bf968ce11f190de252c0d9df3'),
    ('F', 'office_retry_document_rejection_notification(uuid,uuid,branch_enum)', 'ade29b52226d8143da554952e7545494'),
    ('F', 'office_set_document_not_required(uuid,uuid,uuid,branch_enum)', '9b4766b09c18534397ee678987d9d9dd'),
    ('F', 'office_suppress_applicant_onboarding(uuid,uuid,branch_enum)', '87a1647b4262260bb47123ca658b1a7a'),
    ('F', 'office_transition_applicant_workflow(uuid,text,uuid,text,branch_enum)', '57f0fc8db83290c3818abe0c8f414f53'),
    ('F', 'office_verify_applicant_document(uuid,uuid,uuid,branch_enum)', '2cb538a259cab25fcd944620215b5ac2'),
    ('F', 'prepare_document_upload(uuid,uuid,text,text,bigint,uuid,text)', '5ffdb8236c7021a1630bdf681d94dacf'),
    ('F', 'receipt_rollout_status()', '4f3cd0cf6aae3e74cfabfd1fc8960cec'),
    ('F', 'record_applicant_access_event()', 'f868a753a00da68847b8b0fe5a005a4f'),
    ('F', 'requeue_blocked_zvoove_invitation(uuid)', 'a9c789aeb11a276dfa79017bd8dd2e1e'),
    ('F', 'seed_applicant_document_requirements(uuid)', '674dd6cc4c901cc0d309d12bb903a992'),
    ('F', 'set_bank_identification(uuid,text,text,text,text,text)', 'f7059caf3be26b77c273bc29b63d0a2d'),
    ('F', 'set_document_side(uuid,uuid,text)', '17f2f0e55b7262a767a4477a720d2e29'),
    ('F', 'set_updated_at()', '4d6804d5850641a33867814c9e76a714'),
    ('F', 'staff_get_applicant_edit_state(uuid,text,uuid)', '157649f95fa4b62bc615664c39e811f7'),
    ('F', 'staff_get_applicant_section(uuid,text,uuid,text)', '28c012e8603d487402af63a006ee1d69'),
    ('F', 'staff_list_applicant_changes(uuid,text,uuid)', 'f6a9ce99951d6d53ff38dc2afeca8123'),
    ('F', 'staff_update_applicant_profile(uuid,text,uuid,text,jsonb,timestamp with time zone,text,text,text,text,text)', '3d6e552e6d05e308f014d2584774fb85'),
    ('F', 'submit_applicant_onboarding(uuid,boolean,boolean,boolean,text)', 'b71310fe803cd8c45c4742f3e189f4e6'),
    ('F', 'submit_applicant_onboarding_v2(uuid,boolean,boolean,boolean,text,text,text,uuid,text,text)', 'd4514dd7035cb7d4f05ae34cacd70fe8'),
    ('F', 'supersede_document(uuid,uuid)', '674dbd967e658651983ecd6fa2c30d9b'),
    ('F', 'update_additional_info(uuid,text,text,text,date,date)', 'c3a55a83b2cb1c44a3a02a564eea206a'),
    ('F', 'update_address(uuid,text,text,text,text,text,text,text)', 'e3f7929cd72719c47ce53bcecc332b96'),
    ('F', 'update_bank_details(uuid,text,text,text,text,text,text,text,text,text,boolean)', '75ffbd89f8f6826e79ae8ba7666bd6e4'),
    ('F', 'update_employment(uuid,text,text,date,boolean,secondary_employment_type_enum,text,text)', '315b16e05ad5f8390da12a242ee5cba1'),
    ('F', 'update_employment_current_status(uuid,text)', 'b7216632f3e26740071986cf381b8188'),
    ('F', 'update_employment_v2(uuid,text,text,date,boolean,secondary_employment_type_enum,text,text,text,text,boolean,text,date,date,text,boolean,integer,integer,text,boolean)', '59ce6a018c428dd1c03315bfa882fa0a'),
    ('F', 'update_personal_data(uuid,text,text,date,text,text,text,text,text,text,branch_enum)', 'aed4a96856b6330bfe4195f418d6b1dd'),
    ('F', 'verify_zvoove_invitation_attempt_ownership(uuid,uuid,uuid)', '1599b0eb3fa5555dc88cf040c9150fc4'),
    ('F', 'zvoove_create_link(uuid,text,text,text,integer)', '82624ff0f01ecda09f8bbbd2cd39046c'),
    ('F', 'zvoove_discovery_begin_sweep()', '8bdfc7547beaf4a454c7f1e317cf829e'),
    ('F', 'zvoove_discovery_complete_sweep(uuid,boolean,text,integer,integer,integer)', '792c4c27c407365a036a501650c2fdad'),
    ('F', 'zvoove_discovery_record_candidate(uuid,text,integer,date)', '5fc29fb24e38a0a8759cd31686c1bbf7'),
    ('F', 'zvoove_export_acquire_claim(uuid,branch_enum,uuid,text)', '397306da450bf9d3ab156c06e3106f66'),
    ('F', 'zvoove_export_claim_staleness_threshold()', '537ad9f34aa60eb332dbb04617ac6850'),
    ('F', 'zvoove_export_finalize_attempt(uuid,text,text,text[],text,text)', 'cea8717390f49a5c98798a379b4fe429'),
    ('F', 'zvoove_export_reconcile_link_resource(uuid,uuid,text,text)', 'bfd8d8ee5de512171724e0e52084f0a8'),
    ('F', 'zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer,jsonb)', 'd572067e9e330e7b9ac466722682c89a'),
    ('F', 'zvoove_export_record_receipt_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer)', '774cea9e0cbf9c95d0e73f787b7d7462'),
    ('F', 'zvoove_get_link_by_applicant(uuid)', '8be4bfc79992d3ecb69b7c02e0bf97bc'),
    ('F', 'zvoove_get_link_by_personalnummer(text)', '8eb39596736c7e0a64de2af1d3384bc1'),
    ('F', 'zvoove_inbound_acquire_ingestion_lease()', '23b8b19572d5f0c8049abd0f267725f8'),
    ('F', 'zvoove_inbound_activate_polling(timestamp with time zone)', '17e26127d12686e6d4b4b765d008a6b3'),
    ('F', 'zvoove_inbound_admin_discover_candidate(text,text,text)', '2b8d08c59cd72e67a6d489b2e9922fe3'),
    ('F', 'zvoove_inbound_advance_checkpoint(uuid,timestamp with time zone)', '4c7cd05aa4324f7ef9562cea5a0f5792'),
    ('F', 'zvoove_inbound_candidate_claim_staleness_threshold()', '052ed3e499a32f561a7791cd4d11e901'),
    ('F', 'zvoove_inbound_candidate_not_found_count_threshold()', 'b262b2545d6865327d30393e8200bad3'),
    ('F', 'zvoove_inbound_candidate_not_found_elapsed_threshold()', '73f20a11c7c83d1c6130eee6714c7e0b'),
    ('F', 'zvoove_inbound_claim_candidate(uuid)', '79ad503e1479ee2038e516430ef21489'),
    ('F', 'zvoove_inbound_claimed_email_correction(uuid,uuid)', 'f7dde32ff5cb5e7090cf2d2755748888'),
    ('F', 'zvoove_inbound_discover_candidate(uuid,text)', '94c23374a2d7e946d2951a558913e8de'),
    ('F', 'zvoove_inbound_discover_candidate_unleased(text)', '5e49f34f6dabc9fc496db058d79667d4'),
    ('F', 'zvoove_inbound_finalize_candidate(uuid,uuid,text,integer,text)', '274dcac7d41eb4567bb60c15cc8749d5'),
    ('F', 'zvoove_inbound_finalize_candidate_not_found(uuid,uuid)', '74a390dda4023b9795c565532fe35d79'),
    ('F', 'zvoove_inbound_import_candidate(uuid,uuid,text,text,integer,text,text,text,text,text,text)', '429024238a137e92942df0f561839652'),
    ('F', 'zvoove_inbound_ingestion_lease_staleness_threshold()', '5925c53494a8eba7b34137096fe003ab'),
    ('F', 'zvoove_inbound_release_ingestion_lease(uuid)', '485a72de3f2b870fd711e3056956ae82'),
    ('F', 'zvoove_inbound_requeue_blocked(text)', 'dece3fe1bc516242aacc105ac7cc2b8d'),
    ('F', 'zvoove_inbound_requeue_candidate_data_incomplete(uuid)', '7d54795851b7c6beca4fcc611963db9a'),
    ('F', 'zvoove_inbound_requeue_candidate_not_found(uuid)', 'e85296db8eadbba7918cc2d839bb5519'),
    ('F', 'zvoove_inbound_reset_candidate_not_found_streak(uuid,uuid)', '04f958e616a65ce2f312e3b0d33daf81'),
    ('F', 'zvoove_invitation_claim_staleness_threshold()', 'f12aa8537f14313307f9b12c63051da8'),
    ('F', 'zvoove_invitation_failed_backoff_threshold()', 'da15e88b365395d79b6af563e7cb6455'),
    ('F', 'zvoove_invitation_recipient(uuid,uuid)', 'e8916c0a58ff88e9c9d5c133d7eeb72b'),
    ('F', 'zvoove_invitation_reconcile()', '999ddff6e1789cb0aa2945718932ad1d'),
    ('F', 'zvoove_resolve_document_export_by_evidence(uuid,uuid,uuid,text,text,text,text,uuid,text,text,integer,integer,integer)', 'd8adc69e6a2029f926279a3df0ce9f65'),
    ('F', 'zvoove_resolve_document_export_reconciliation(uuid,uuid,text)', '19fbea3cfdd8c29b4fb51835f4262a56'),
    ('F', 'zvoove_resolve_receipt_export_by_evidence(uuid,uuid,uuid,text,text,text,text,uuid,text,text,integer,integer,integer)', '71d3b7f0778407ed10f5b717b3405ed5'),
    ('F', 'zvoove_update_link_resource(uuid,text,text)', 'db2908947bff59ff7c3980cd6d397c36'),
    ('G', 'applicant_access_events.guard_applicant_access_events_immutable', ''),
    ('G', 'applicant_access_events.guard_applicant_access_events_no_truncate', ''),
    ('G', 'applicant_change_event_fields.guard_applicant_change_event_fields_immutable', ''),
    ('G', 'applicant_change_event_fields.guard_applicant_change_event_fields_no_truncate', ''),
    ('G', 'applicant_change_events.guard_applicant_change_events_immutable', ''),
    ('G', 'applicant_change_events.guard_applicant_change_events_no_truncate', ''),
    ('G', 'applicant_document_requirements.set_applicant_document_requirements_updated_at', ''),
    ('G', 'applicant_documents.set_applicant_documents_updated_at', ''),
    ('G', 'applicant_export_history.guard_export_history_not_suppressed', ''),
    ('G', 'applicant_invitations.set_applicant_invitations_updated_at', ''),
    ('G', 'applicant_office_workflow.set_applicant_office_workflow_updated_at', ''),
    ('G', 'applicant_profiles.applicant_profiles_bank_identification_binding', ''),
    ('G', 'applicant_profiles.set_applicant_profiles_updated_at', ''),
    ('G', 'applicant_submissions.guard_applicant_submissions_immutable', ''),
    ('G', 'applicant_submissions.guard_applicant_submissions_no_truncate', ''),
    ('G', 'applicant_zvoove_export_attempts.guard_zvoove_export_attempt_not_suppressed', ''),
    ('G', 'applicants.clear_onboarding_suppression_on_submit', ''),
    ('G', 'applicants.record_applicant_access_event_insert', ''),
    ('G', 'applicants.record_applicant_access_event_session', ''),
    ('G', 'applicants.set_applicants_updated_at', ''),
    ('G', 'document_reminders.set_document_reminders_updated_at', ''),
    ('G', 'office_notes.set_office_notes_updated_at', ''),
    ('G', 'onboarding_form_versions.guard_onboarding_form_versions_immutable', ''),
    ('G', 'onboarding_form_versions.guard_onboarding_form_versions_no_truncate', ''),
    ('G', 'submission_receipt_historical_authorizations.guard_receipt_historical_authorizations_immutable', ''),
    ('G', 'submission_receipt_rollout.guard_receipt_rollout_immutable', ''),
    ('G', 'submission_receipt_rollout.guard_receipt_rollout_no_truncate', ''),
    ('G', 'submission_receipts.guard_submission_receipts_immutable', ''),
    ('G', 'submission_receipts.guard_submission_receipts_no_truncate', ''),
    ('G', 'zvoove_discovery_state.set_zvoove_discovery_state_updated_at', ''),
    ('G', 'zvoove_inbound_candidates.set_zvoove_inbound_candidates_updated_at', ''),
    ('G', 'zvoove_inbound_checkpoint.set_zvoove_inbound_checkpoint_updated_at', ''),
    ('G', 'zvoove_links.set_zvoove_links_updated_at', ''),
    ('G', 'zvoove_office_branches.set_zvoove_office_branches_updated_at', ''),
    ('T', 'applicant_access_events', '6cbaafb952f3876a26569b4acd327772'),
    ('T', 'applicant_change_event_fields', 'd849c9fb4c15822a118b20ac23b2b10d'),
    ('T', 'applicant_change_events', 'c84acdf242d2a83e4aefb6923c209ae7'),
    ('T', 'applicant_document_reminders', 'f029e978e00edf64b34fce8133ea637a'),
    ('T', 'applicant_document_requirement_completions', 'b307a5b337a6f878311d692aa74f0d60'),
    ('T', 'applicant_document_requirement_waivers', 'cc395bcb37366f68f8c3cd21542332ae'),
    ('T', 'applicant_document_requirements', '19505bd19748dd9ae6eb21396b4015eb'),
    ('T', 'applicant_documents', '4cd53f2d89e246f21a0a269b59884702'),
    ('T', 'applicant_export_history', 'c9ed460b02d20dd78f13be4d1dc0d600'),
    ('T', 'applicant_information_request_deliveries', '918df44cadc99bbeddc628510537813c'),
    ('T', 'applicant_information_requests', '4c8826d90ee290381cd6c48a4840e659'),
    ('T', 'applicant_invitation_attempts', 'bfad15f8537d2bc551052e2fb0173373'),
    ('T', 'applicant_invitations', '33728ca2f380378af525dc1338f08134'),
    ('T', 'applicant_nachreichung_completions', '893be7dfdd698ff725830461cdc6498b'),
    ('T', 'applicant_office_workflow', '7c9744ffc213474d7852a1c7f3746169'),
    ('T', 'applicant_onboarding_suppressions', 'bbf41fdeba24fe26069b29b0e01f69ab'),
    ('T', 'applicant_profiles', '514cf59649f979d371fd7073ce581aa0'),
    ('T', 'applicant_recovery_tokens', '650f1ba594ef18200fef650adff2e9c1'),
    ('T', 'applicant_submissions', 'b7a06de1ebb697fa1330662a16e53909'),
    ('T', 'applicant_workflow_events', '11f465d045bf00c571bca7335ed97b91'),
    ('T', 'applicant_zvoove_document_export_sources', '8253ab77811ca795c285db92433248e6'),
    ('T', 'applicant_zvoove_document_exports', '8649d8dacfa84c3ca5f854c81c6ba4af'),
    ('T', 'applicant_zvoove_export_attempts', '8096646d741753abef4773e74b9f8180'),
    ('T', 'applicants', '3ea1bf55a08296cc67e58b233e03dbad'),
    ('T', 'document_reminders', '12dfd5b999f38e1d524b309d89c958a1'),
    ('T', 'lohn_acknowledged_documents', 'f0f42a90064d977fd1b42a50c7d429d2'),
    ('T', 'lohn_document_checks', 'a97a9eb163e01324591aacecbf2b1d45'),
    ('T', 'lohn_review_completions', 'bf190318aa935aa7925b9d77b968cf44'),
    ('T', 'lohn_users', 'cc7db0157c4ff6b20dc0970474a6aa05'),
    ('T', 'office_notes', '199e39bbc134c3f15441be7208e589be'),
    ('T', 'office_users', '7328a1d5498a2a8c08ee04e5b6a450a0'),
    ('T', 'onboarding_form_versions', '01a2effed02182f146557f2607262b96'),
    ('T', 'submission_receipt_historical_authorizations', 'c8c097954cac0ec029219479bc5a8e3e'),
    ('T', 'submission_receipt_rollout', '8ac57cfd1753271c17f63a3a81433fb6'),
    ('T', 'submission_receipts', '499cbf00ccdf3bd92d8dfee14e18301e'),
    ('T', 'zvoove_discovery_state', '5d1c0283eca0c8e67414a65a3c8ffe1e'),
    ('T', 'zvoove_discovery_sweeps', '48e7936a6ee22ffef6520564f086ed77'),
    ('T', 'zvoove_inbound_candidates', 'bc08aa773274b966a4793a857070d591'),
    ('T', 'zvoove_inbound_checkpoint', 'a32bed71341116273d4d1f986fb133ef'),
    ('T', 'zvoove_inbound_email_corrections', 'b2b55b603a512ad43b758b7409090d32'),
    ('T', 'zvoove_links', 'e68c5bd8bbb32a7f4561289b02e131c2'),
    ('T', 'zvoove_office_branches', '99a49899c98a4b292ee336a23b4e5a3e')
  ),
  actual(kind, name, md5) as (
    select split_part(l, '|', 1), split_part(l, '|', 2), split_part(l, '|', 3) from (
select 'F|'||p.oid::regprocedure::text||'|'||md5(pg_get_functiondef(p.oid))
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public' and p.prokind='f' and p.proname not ilike '%belehrung%'
union all
select 'T|'||c.relname||'|'||md5(string_agg(a.attname||':'||format_type(a.atttypid,a.atttypmod)||':'||a.attnotnull::text, ',' order by a.attnum))
from pg_class c join pg_namespace n on n.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid and a.attnum>0 and not a.attisdropped
where n.nspname='public' and c.relkind='r' and c.relname not ilike '%belehrung%' group by c.relname
union all
select 'G|'||c.relname||'.'||t.tgname||'|'
from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
where not t.tgisinternal and n.nspname='public' and c.relname not ilike '%belehrung%' and t.tgname not ilike '%belehrung%'
order by 1
    ) q(l)
  ),
  diffs as (
    select 'missing: ' || e.kind || ' ' || e.name as d from expected e
      where not exists (select 1 from actual a where a.kind = e.kind and a.name = e.name)
    union all
    select 'different definition: ' || e.kind || ' ' || e.name from expected e
      join actual a on a.kind = e.kind and a.name = e.name where a.md5 <> e.md5
    union all
    select 'unexpected object: ' || a.kind || ' ' || a.name from actual a
      where not exists (select 1 from expected e where e.kind = a.kind and e.name = a.name)
        and not (a.kind = 'F' and a.name = 'rls_auto_enable()')
  )
  select string_agg(d, E'\n' order by d) into v_bad from diffs;

  if v_bad is not null then
    raise exception E'PREFLIGHT FAILED: the live schema differs from the expected baseline:\n%', v_bad;
  end if;

  raise notice 'PREFLIGHT OK: schema matches the expected baseline (% objects).', 276;
end
$preflight$;
