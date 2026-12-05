import User from '../models/User.js';

/**
 * Enforce roles using the persisted account, never the role claim in a JWT.
 * Must run after authenticateToken.
 */
export function requireRole(...allowedRoles) {
    if (allowedRoles.length === 0 || allowedRoles.some(role => !['contributor', 'organization'].includes(role))) {
        throw new TypeError('requireRole needs one or more supported account roles');
    }

    return async function roleAuthorization(req, res, next) {
        if (!req.user?.id) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        try {
            const accountQuery = User.findById(req.user.id);
            const account = await (typeof accountQuery.select === 'function'
                ? accountQuery.select('role')
                : accountQuery);
            if (!account) {
                return res.status(401).json({ error: 'Authenticated account no longer exists' });
            }
            if (!allowedRoles.includes(account.role)) {
                return res.status(403).json({
                    error: 'Insufficient permissions for this resource',
                    requiredRoles: allowedRoles,
                });
            }

            req.account = account;
            return next();
        } catch (error) {
            return next(error);
        }
    };
}

/**
 * Repository membership is scoped to the authenticated organization document.
 * Never authorize against a repository name supplied by the client alone.
 */
export function organizationOwnsRepository(organization, repositoryName) {
    if (organization?.role !== 'organization' || !Array.isArray(organization.repositories)) {
        return false;
    }
    const requested = String(repositoryName || '').toLowerCase();
    return organization.repositories.some(repository =>
        typeof repository.name === 'string' && repository.name.toLowerCase() === requested
    );
}
