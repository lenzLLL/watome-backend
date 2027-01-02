# API Watome v2 : les routes

Toutes les routes sont sous `https://watome-backend.vercel.app`. Sauf mention « public », elles demandent `Authorization: Bearer <jeton Firebase>`. Les réponses sont `{ "data": … }` ; une erreur est `{ "error": { "code", "message" } }` avec un message en français à afficher tel quel.

Fichier généré depuis `src/modules` ; le détail des champs est dans chaque routeur (schémas zod).

## Session

- `POST /api/v1/auth/session`
- `GET /api/v1/auth/me`
- `POST /api/v1/auth/logout`

## Compte, espaces, notifications

- `GET /api/v1/me`
- `PATCH /api/v1/me`
- `DELETE /api/v1/me`
- `GET /api/v1/me/spaces`
- `GET /api/v1/me/invitations`
- `GET /api/v1/me/notifications`
- `GET /api/v1/me/notifications/count`
- `POST /api/v1/me/notifications/read`

## Invitations

- `GET /api/v1/projects/:projectId/invitations`
- `POST /api/v1/projects/:projectId/invitations`
- `DELETE /api/v1/projects/:projectId/invitations/:invitationId`
- `GET /api/v1/invitations/:code` (public)
- `POST /api/v1/invitations/:code/accept`

## Entreprises

- `GET /api/v1/organisations`
- `POST /api/v1/organisations`
- `GET /api/v1/organisations/:orgId`
- `PATCH /api/v1/organisations/:orgId`
- `PATCH /api/v1/organisations/:orgId/members/:userId`
- `GET /api/v1/organisations/:orgId/invitations`
- `POST /api/v1/organisations/:orgId/invitations`
- `DELETE /api/v1/organisations/:orgId/invitations/:invitationId`

## Chantiers

- `GET /api/v1/projects/:projectId/levels`
- `POST /api/v1/projects/:projectId/levels`
- `PATCH /api/v1/projects/:projectId/levels/:levelId`
- `POST /api/v1/projects/:projectId/levels/:levelId/rooms`
- `PATCH /api/v1/projects/:projectId/rooms/:roomId`
- `GET /api/v1/projects/:projectId/network-photos`
- `POST /api/v1/projects/:projectId/network-photos`
- `GET /api/v1/projects/:projectId/land`
- `PUT /api/v1/projects/:projectId/land`
- `PUT /api/v1/projects/:projectId/land/markers/:label`
- `DELETE /api/v1/projects/:projectId/land/markers/:label`
- `GET /api/v1/projects/:projectId/documents`
- `POST /api/v1/projects/:projectId/documents`
- `GET /api/v1/projects/:projectId/documents/:documentId`
- `POST /api/v1/projects/:projectId/documents/:documentId/versions`
- `PATCH /api/v1/projects/:projectId/documents/:documentId/versions/:number/review`
- `GET /api/v1/projects/:projectId/expenses`
- `POST /api/v1/projects/:projectId/expenses`
- `PATCH /api/v1/projects/:projectId/expenses/:expenseId/review`
- `POST /api/v1/projects/:projectId/expenses/:expenseId/reply`
- `GET /api/v1/projects/:projectId/transfers`
- `POST /api/v1/projects/:projectId/transfers`
- `POST /api/v1/projects/:projectId/transfers/:transferId/confirm`
- `GET /api/v1/projects/:projectId/fund-requests`
- `POST /api/v1/projects/:projectId/fund-requests`
- `POST /api/v1/projects/:projectId/fund-requests/:requestId/refuse`
- `GET /api/v1/projects/:projectId/invoices`
- `POST /api/v1/projects/:projectId/invoices`
- `PATCH /api/v1/projects/:projectId/invoices/:invoiceId`
- `GET /api/v1/projects/:projectId/payments`
- `POST /api/v1/projects/:projectId/payments`
- `GET /api/v1/projects/:projectId/cash`
- `GET /api/v1/projects/:projectId/checks`
- `POST /api/v1/projects/:projectId/checks`
- `PATCH /api/v1/projects/:projectId/checks/:checkId/items`
- `POST /api/v1/projects/:projectId/checks/:checkId/complete`
- `GET /api/v1/projects/:projectId/reserves`
- `POST /api/v1/projects/:projectId/reserves`
- `PATCH /api/v1/projects/:projectId/reserves/:reserveId`
- `GET /api/v1/projects`
- `POST /api/v1/projects`
- `GET /api/v1/projects/:projectId`
- `PATCH /api/v1/projects/:projectId`
- `POST /api/v1/projects/:projectId/uploads`
- `GET /api/v1/projects/:projectId/dashboard`
- `GET /api/v1/projects/:projectId/members`
- `POST /api/v1/projects/:projectId/members`
- `PATCH /api/v1/projects/:projectId/members/:userId`
- `GET /api/v1/projects/:projectId/stages`
- `POST /api/v1/projects/:projectId/stages`
- `PATCH /api/v1/projects/:projectId/stages/:stageId`
- `DELETE /api/v1/projects/:projectId/stages/:stageId`
- `PATCH /api/v1/projects/:projectId/stages/:stageId/progress`
- `PATCH /api/v1/projects/:projectId/stages/:stageId/review`
- `GET /api/v1/projects/:projectId/activity`
- `GET /api/v1/projects/:projectId/workers`
- `POST /api/v1/projects/:projectId/workers`
- `PATCH /api/v1/projects/:projectId/workers/:workerId`
- `GET /api/v1/projects/:projectId/attendance/:date`
- `PUT /api/v1/projects/:projectId/attendance/:date`
- `POST /api/v1/projects/:projectId/attendance/:date/validate`
- `GET /api/v1/projects/:projectId/attendance-summary`
- `GET /api/v1/projects/:projectId/tasks`
- `POST /api/v1/projects/:projectId/tasks`
- `PATCH /api/v1/projects/:projectId/tasks/:taskId`
- `DELETE /api/v1/projects/:projectId/tasks/:taskId`
- `GET /api/v1/projects/:projectId/reports`
- `POST /api/v1/projects/:projectId/reports`
- `GET /api/v1/projects/:projectId/photos`
- `POST /api/v1/projects/:projectId/photos`
- `DELETE /api/v1/projects/:projectId/photos/:photoId`
- `GET /api/v1/projects/:projectId/stock`
- `POST /api/v1/projects/:projectId/stock`
- `PATCH /api/v1/projects/:projectId/stock/:itemId`
- `POST /api/v1/projects/:projectId/stock/:itemId/movements`
- `GET /api/v1/projects/:projectId/orders`
- `POST /api/v1/projects/:projectId/orders`
- `PATCH /api/v1/projects/:projectId/orders/:orderId`

## Biens

- `GET /api/v1/properties/:propertyId/equipment`
- `POST /api/v1/properties/:propertyId/equipment`
- `PATCH /api/v1/properties/:propertyId/equipment/:equipmentId`
- `POST /api/v1/properties/:propertyId/equipment/:equipmentId/serviced`
- `GET /api/v1/properties/:propertyId/maintenance`
- `POST /api/v1/properties/:propertyId/maintenance`
- `PATCH /api/v1/properties/:propertyId/maintenance/:repairId`
- `POST /api/v1/properties/:propertyId/maintenance/:repairId/service-request`
- `GET /api/v1/properties/:propertyId/units/:unitId/meters`
- `POST /api/v1/properties/:propertyId/units/:unitId/meters`
- `GET /api/v1/properties/:propertyId/decisions`
- `POST /api/v1/properties/:propertyId/decisions`
- `POST /api/v1/properties/:propertyId/decisions/:decisionId/votes`
- `GET /api/v1/properties/:propertyId/taxes`
- `POST /api/v1/properties/:propertyId/taxes`
- `POST /api/v1/properties/:propertyId/taxes/:taxId/paid`
- `GET /api/v1/properties/:propertyId/issues`
- `POST /api/v1/properties/:propertyId/issues`
- `PATCH /api/v1/properties/:propertyId/issues/:issueId`
- `GET /api/v1/properties/:propertyId/preventive`
- `POST /api/v1/properties/:propertyId/preventive`
- `POST /api/v1/properties/:propertyId/preventive/:taskId/done`
- `GET /api/v1/properties`
- `POST /api/v1/properties`
- `POST /api/v1/properties/from-project/:projectId`
- `GET /api/v1/properties/:propertyId`
- `PATCH /api/v1/properties/:propertyId`
- `GET /api/v1/properties/:propertyId/members`
- `POST /api/v1/properties/:propertyId/members`
- `PATCH /api/v1/properties/:propertyId/members/:userId`
- `DELETE /api/v1/properties/:propertyId/members/:userId`
- `POST /api/v1/properties/:propertyId/units`
- `PATCH /api/v1/properties/:propertyId/units/:unitId`
- `GET /api/v1/properties/:propertyId/leases`
- `POST /api/v1/properties/:propertyId/units/:unitId/leases`
- `POST /api/v1/properties/:propertyId/leases/:leaseId/end`
- `POST /api/v1/properties/:propertyId/leases/:leaseId/invite`
- `GET /api/v1/properties/:propertyId/rents`
- `POST /api/v1/properties/:propertyId/rents/:rentId/payments`
- `POST /api/v1/properties/:propertyId/rents/:rentId/remind`
- `GET /api/v1/properties/:propertyId/rents/:rentId/receipt`
- `GET /api/v1/properties/:propertyId/units/:unitId/inspections`
- `POST /api/v1/properties/:propertyId/units/:unitId/inspections`
- `POST /api/v1/properties/:propertyId/inspections/:inspectionId/sign`

## Fichiers

- `POST /api/v1/uploads`
- `GET /api/v1/uploads/download`
- `POST /api/v1/uploads/videos`
- `POST /api/v1/uploads/videos/part`
- `POST /api/v1/uploads/videos/complete`
- `POST /api/v1/uploads/videos/abort`

## Annonces

- `GET /api/v1/listings` (public)
- `GET /api/v1/listings/feed` (public)
- `GET /api/v1/listings/mine`
- `GET /api/v1/listings/favorites`
- `GET /api/v1/listings/searches`
- `POST /api/v1/listings/searches`
- `POST /api/v1/listings/searches/:searchId/seen`
- `DELETE /api/v1/listings/searches/:searchId`
- `GET /api/v1/listings/:listingId` (public)
- `POST /api/v1/listings`
- `PATCH /api/v1/listings/:listingId`
- `DELETE /api/v1/listings/:listingId`
- `POST /api/v1/listings/:listingId/favorite`
- `DELETE /api/v1/listings/:listingId/favorite`
- `POST /api/v1/listings/:listingId/contacts`
- `GET /api/v1/listings/:listingId/contacts`

## Services et artisans

- `GET /api/v1/services/trades` (public)
- `GET /api/v1/services/artisans` (public)
- `GET /api/v1/services/artisans/:artisanId` (public)
- `GET /api/v1/services/artisan-profile`
- `PUT /api/v1/services/artisan-profile`
- `POST /api/v1/services/requests`
- `GET /api/v1/services/requests/mine`
- `GET /api/v1/services/requests/:requestId`
- `POST /api/v1/services/requests/:requestId/cancel`
- `GET /api/v1/services/inbox`
- `POST /api/v1/services/requests/:requestId/quotes`
- `POST /api/v1/services/quotes/:quoteId/withdraw`
- `POST /api/v1/services/quotes/:quoteId/accept`
- `GET /api/v1/services/jobs`
- `GET /api/v1/services/jobs/:jobId`
- `POST /api/v1/services/jobs/:jobId/status`
- `POST /api/v1/services/jobs/:jobId/confirm`
- `POST /api/v1/services/jobs/:jobId/dispute`
- `POST /api/v1/services/jobs/:jobId/refund`
- `POST /api/v1/services/jobs/:jobId/review`
- `GET /api/v1/services/earnings`
