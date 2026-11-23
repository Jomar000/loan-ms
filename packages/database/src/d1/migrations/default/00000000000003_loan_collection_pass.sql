ALTER TABLE `loan`
ADD COLUMN `passed_days` integer NOT NULL DEFAULT 0 CHECK(`passed_days` >= 0);
--> statement-breakpoint
CREATE TABLE `loan_collection_pass` (
    `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    `public_id` text NOT NULL,
    `organization_id` text NOT NULL,
    `loan_id` integer NOT NULL,
    `loan_installment_id` integer NOT NULL,
    `pass_date` text NOT NULL,
    `idempotency_key` text NOT NULL,
    `created_by_user_id` text NOT NULL,
    `created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
    CONSTRAINT `loan_collection_pass_organization_id_id_unique` UNIQUE(`organization_id`, `id`),
    CONSTRAINT `loan_collection_pass_organization_id_public_id_unique` UNIQUE(`organization_id`, `public_id`),
    CONSTRAINT `loan_collection_pass_organization_idempotency_key_unique` UNIQUE(`organization_id`, `idempotency_key`),
    CONSTRAINT `loan_collection_pass_fk_loan` FOREIGN KEY (`organization_id`, `loan_id`) REFERENCES `loan`(`organization_id`, `id`),
    CONSTRAINT `loan_collection_pass_fk_installment` FOREIGN KEY (`organization_id`, `loan_installment_id`) REFERENCES `loan_installment`(`organization_id`, `id`),
    CONSTRAINT `loan_collection_pass_fk_created_by_member` FOREIGN KEY (`organization_id`, `created_by_user_id`) REFERENCES `member`(`organization_id`, `user_id`),
    CONSTRAINT `loan_collection_pass_check_date` CHECK(length(`pass_date`) = 10 AND `pass_date` GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
);
--> statement-breakpoint
CREATE INDEX `loan_collection_pass_idx_loan_date`
ON `loan_collection_pass` (`organization_id`, `loan_id`, `pass_date`);
--> statement-breakpoint
CREATE INDEX `loan_collection_pass_idx_installment_date`
ON `loan_collection_pass` (`organization_id`, `loan_installment_id`, `created_at`);
