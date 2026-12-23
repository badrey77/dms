<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false>
<#-- Tenant branding: realm attributes when the login bean exposes them, else the realm display name (set to the tenant name at provisioning). -->
<#assign tenantName = (realm.attributes['dms.tenantName'])!(realm.displayName)!(realm.name)>
<#assign tenantLogo = (realm.attributes['dms.logoUrl'])!"">
<!DOCTYPE html>
<#assign dmsLang = (locale.currentLanguageTag)!'en'>
<#-- Each language in its own name, whatever the page language (Keycloak's label is "Arabic (العربية)" on an English page). -->
<#assign dmsOwnNames = {'en': 'English', 'fr': 'Français', 'ar': 'العربية'}>
<html lang="${dmsLang}" dir="${dmsLang?starts_with('ar')?then('rtl', 'ltr')}" class="${properties.kcHtmlClass!}">
<head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex, nofollow">
    <title>${msg("loginTitle", tenantName)}</title>
    <link rel="icon" href="${url.resourcesPath}/img/favicon.ico" />
    <#if properties.stylesCommon?has_content>
        <#list properties.stylesCommon?split(' ') as style>
            <link href="${url.resourcesCommonPath}/${style}" rel="stylesheet" />
        </#list>
    </#if>
    <#if properties.styles?has_content>
        <#list properties.styles?split(' ') as style>
            <link href="${url.resourcesPath}/${style}" rel="stylesheet" />
        </#list>
    </#if>
</head>
<body class="${properties.kcBodyClass!}">
<div class="${properties.kcLoginClass!}">
    <div id="kc-header" class="${properties.kcHeaderClass!}">
        <div id="kc-header-wrapper" class="${properties.kcHeaderWrapperClass!} dms-brand">
            <#if tenantLogo?has_content>
                <img class="dms-brand-logo" src="${tenantLogo}" alt="" />
            </#if>
            <span class="dms-brand-name">${tenantName}</span>
        </div>
    </div>
    <#if realm.internationalizationEnabled && locale?? && locale.supported?size gt 1>
        <nav id="kc-locale" class="dms-locale" aria-label="${msg("languageLabel")}">
            <#list locale.supported as l>
                <a href="${l.url}" lang="${l.languageTag}"<#if l.languageTag == dmsLang> aria-current="true"</#if>>${dmsOwnNames[l.languageTag]!l.label}</a>
            </#list>
        </nav>
    </#if>
    <div class="${properties.kcFormCardClass!}">
        <header class="${properties.kcFormHeaderClass!}">
            <h1 id="kc-page-title"><#nested "header"></h1>
        </header>
        <div id="kc-content">
            <div id="kc-content-wrapper">
                <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
                    <div class="alert alert-${message.type}" role="alert">
                        <span class="kc-feedback-text">${kcSanitize(message.summary)?no_esc}</span>
                    </div>
                </#if>
                <#nested "form">
                <#if auth?has_content && auth.showTryAnotherWayLink()>
                    <form id="kc-select-try-another-way-form" action="${url.loginAction}" method="post">
                        <input type="hidden" name="tryAnotherWay" value="on"/>
                        <a href="#" id="try-another-way" onclick="document.forms['kc-select-try-another-way-form'].submit();return false;">${msg("doTryAnotherWay")}</a>
                    </form>
                </#if>
                <#nested "socialProviders">
                <#if displayInfo>
                    <div id="kc-info" class="${properties.kcSignUpClass!}">
                        <div id="kc-info-wrapper" class="${properties.kcInfoAreaWrapperClass!}">
                            <#nested "info">
                        </div>
                    </div>
                </#if>
            </div>
        </div>
    </div>
</div>
</body>
</html>
</#macro>
